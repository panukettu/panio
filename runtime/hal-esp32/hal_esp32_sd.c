/* SD cards over SDMMC (1 bit) or SDSPI, with ESP-IDF's FAT file system.
 *
 * The drivers block, so one worker task runs every operation and then wakes the executor. */

#include "hal_esp32_internal.h"

#if defined(PANIO_USE_SD) && PANIO_USE_SD

#include <errno.h>
#include <fcntl.h>
#include <stdatomic.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "driver/gpio.h"
#include "driver/sdspi_host.h"
#include "esp_vfs_fat.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdmmc_cmd.h"
#include "soc/soc_caps.h"

#if SOC_SDMMC_HOST_SUPPORTED
#include "driver/sdmmc_host.h"
#endif
#if SOC_SDMMC_USE_IOMUX
#include "soc/sdmmc_pins.h"
#endif

#define ROOT "/sdcard"
#define ROOT_BYTES (sizeof ROOT - 1)
#define PATH_CAP 256
#define SPI_BUSES (SOC_SPI_PERIPH_NUM - 1)
#define WORKER_STACK 6144
#define WORKER_PRIORITY 1 /* that of the executors, because SDSPI polls the bus */

typedef struct {
  panio_sd_fs_err_t (*run)(void);
  panio_sd_cfg_t cfg;
  const uint8_t *data;
  uint8_t *buf;
  size_t len;
  uint32_t offset;
  bool append;
  size_t *out_len;
  uint32_t *out_size;
  bool *out_is_dir;
  panio_sd_fs_err_t *out_err;
  uint8_t task_id;
  uint8_t core;
} request_t;

static atomic_bool busy;
static request_t request;
static char full_path[PATH_CAP];
static TaskHandle_t worker;
static sdmmc_card_t *volatile card; /* NULL = not mounted */
static bool card_lost; /* pulled out, and has to be mounted again */
static spi_host_device_t spi_host;
static bool on_spi;

/* ---- Paths & errors ---- */

/* FatFs ignores dots and spaces at the end of a name, so `..` and the like name nothing. */
static bool name_ok(const char *name, size_t len) {
  if (strspn(name, ". ") >= len) return false;
  for (size_t i = 0; i < len; i++) {
    if ((uint8_t)name[i] < ' ' || strchr("\\:*?\"<>|\x7f", name[i]) != NULL) return false;
  }
  return true;
}

static bool normalize(const char *path) {
  size_t used = ROOT_BYTES;
  memcpy(full_path, ROOT, ROOT_BYTES);
  for (path += strspn(path, "/"); *path != '\0'; path += strspn(path, "/")) {
    size_t len = strcspn(path, "/");
    if (used + 1 + len >= PATH_CAP || !name_ok(path, len)) return false;
    full_path[used] = '/';
    memcpy(&full_path[used + 1], path, len);
    used += 1 + len;
    path += len;
  }
  full_path[used] = '\0';
  return used > ROOT_BYTES;
}

static panio_sd_fs_err_t fs_error(int error) {
  switch (error) {
    case 0: return PANIO_SD_OK_ERR;
    case ENOENT: return PANIO_SD_NOT_FOUND;
    case EEXIST: return PANIO_SD_EXISTS;
    case ENOSPC: return PANIO_SD_NO_SPACE;
    case ENODEV: return PANIO_SD_NO_CARD;
    case EACCES:
    case EINVAL: return PANIO_SD_INVALID;
    default: return PANIO_SD_IO_ERROR;
  }
}

static panio_sd_fs_err_t mount_error(esp_err_t err) {
  switch (err) {
    case ESP_OK: return PANIO_SD_OK_ERR;
    case ESP_ERR_TIMEOUT: return PANIO_SD_NO_CARD;
    case ESP_ERR_INVALID_ARG:
    case ESP_ERR_INVALID_STATE: return PANIO_SD_INVALID;
    default: return PANIO_SD_IO_ERROR;
  }
}

/* ---- Card ---- */

/* The status check notices a card that was pulled out. */
static const esp_vfs_fat_mount_config_t mount_config = {
    .max_files = 1,
    .disk_status_check_enable = true,
};

static bool is_output(uint8_t pin) {
#ifdef PANIO_ESP32_POWER_HOLD_PIN
  if (pin == PANIO_ESP32_POWER_HOLD_PIN) return false;
#endif
  return pin < GPIO_NUM_MAX && GPIO_IS_VALID_OUTPUT_GPIO(pin);
}

static int clock_khz(uint32_t freq_hz, int max_khz) {
  if (freq_hz == 0) return SDMMC_FREQ_DEFAULT;
  uint32_t khz = freq_hz / 1000;
  if (khz < SDMMC_FREQ_PROBING) return SDMMC_FREQ_PROBING;
  return khz < (uint32_t)max_khz ? (int)khz : max_khz;
}

#if SOC_SDMMC_HOST_SUPPORTED

/* Without a GPIO matrix the driver ignores the configured pins. */
static bool sdmmc_pins_ok(const panio_sd_cfg_t *cfg) {
#if SOC_SDMMC_USE_IOMUX
  return cfg->clk == SDMMC_SLOT1_IOMUX_PIN_NUM_CLK && cfg->cmd == SDMMC_SLOT1_IOMUX_PIN_NUM_CMD &&
         cfg->d0 == SDMMC_SLOT1_IOMUX_PIN_NUM_D0;
#else
  if (cfg->clk == cfg->cmd || cfg->clk == cfg->d0 || cfg->cmd == cfg->d0) return false;
  return is_output(cfg->clk) && is_output(cfg->cmd) && is_output(cfg->d0);
#endif
}

static esp_err_t mount_sdmmc(const panio_sd_cfg_t *cfg, sdmmc_card_t **out_card) {
  if (!sdmmc_pins_ok(cfg)) return ESP_ERR_INVALID_ARG;
  sdmmc_host_t host = SDMMC_HOST_DEFAULT();
  host.max_freq_khz = clock_khz(cfg->freq_hz, SDMMC_FREQ_HIGHSPEED);
  sdmmc_slot_config_t slot = SDMMC_SLOT_CONFIG_DEFAULT();
  slot.width = 1;
  slot.clk = (gpio_num_t)cfg->clk;
  slot.cmd = (gpio_num_t)cfg->cmd;
  slot.d0 = (gpio_num_t)cfg->d0;
  slot.flags |= SDMMC_SLOT_FLAG_INTERNAL_PULLUP;
  const uint8_t pins[] = {cfg->clk, cfg->cmd, cfg->d0};
  for (size_t i = 0; i < sizeof pins; i++)
    panio_hal_gpio_configure(pins[i], PANIO_GPIO_INPUT, PANIO_GPIO_PULL_NONE);
  return esp_vfs_fat_sdmmc_mount(ROOT, &host, &slot, &mount_config, out_card);
}

#else

static esp_err_t mount_sdmmc(const panio_sd_cfg_t *cfg, sdmmc_card_t **out_card) {
  (void)cfg, (void)out_card;
  return ESP_ERR_INVALID_ARG;
}

#endif

/* The pull-ups keep CS high until it is driven and let a missing card read as 0xff. */
static esp_err_t attach_sdspi(const panio_sd_cfg_t *cfg, sdmmc_card_t **out_card) {
  sdmmc_host_t host = SDSPI_HOST_DEFAULT();
  host.max_freq_khz = clock_khz(cfg->freq_hz, SDMMC_FREQ_DEFAULT);
  sdspi_device_config_t device = SDSPI_DEVICE_CONFIG_DEFAULT();
  device.host_id = spi_host;
  device.gpio_cs = (gpio_num_t)cfg->cs;
  panio_hal_gpio_configure(cfg->cs, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_UP);
  if (is_output(cfg->miso)) gpio_pullup_en((gpio_num_t)cfg->miso);
  return esp_vfs_fat_sdspi_mount(ROOT, &host, &device, &mount_config, out_card);
}

static esp_err_t mount_sdspi(const panio_sd_cfg_t *cfg, sdmmc_card_t **out_card) {
  if (cfg->bus >= SPI_BUSES || cfg->miso == PANIO_PIN_NONE) return ESP_ERR_INVALID_ARG;
  if (!is_output(cfg->cs) || cfg->cs == cfg->sck || cfg->cs == cfg->mosi || cfg->cs == cfg->miso)
    return ESP_ERR_INVALID_ARG;
  spi_host = panio_esp32_spi_host_of(cfg->bus);
  esp_err_t err = panio_esp32_spi_host_acquire(spi_host, cfg->mosi, cfg->miso, cfg->sck);
  if (err != ESP_OK) return err;
  err = attach_sdspi(cfg, out_card);
  if (err != ESP_OK) panio_esp32_spi_host_release(spi_host);
  return err;
}

static void unmount_card(void) {
  if (card == NULL) return;
  esp_vfs_fat_sdcard_unmount(ROOT, card);
  card = NULL;
  if (on_spi) panio_esp32_spi_host_release(spi_host);
}

static panio_sd_fs_err_t mount_card(void) {
  const panio_sd_cfg_t *cfg = &request.cfg;
  sdmmc_card_t *found = NULL;
  unmount_card();
  esp_err_t err = cfg->sdmmc ? mount_sdmmc(cfg, &found) : mount_sdspi(cfg, &found);
  if (err != ESP_OK) return mount_error(err);
  on_spi = !cfg->sdmmc;
  card_lost = false;
  card = found;
  return PANIO_SD_OK_ERR;
}

/* ---- Files ---- */

/* FAT offsets are unsigned, and the driver casts the signed off_t back. */
static panio_sd_fs_err_t read_file(void) {
  int fd = open(full_path, O_RDONLY);
  if (fd < 0) return fs_error(errno);
  ssize_t len = pread(fd, request.buf, request.len, (off_t)request.offset);
  int error = len < 0 ? errno : 0;
  close(fd);
  if (error == 0) *request.out_len = (size_t)len;
  return fs_error(error);
}

static int write_all(int fd) {
  while (request.len > 0) {
    ssize_t written = write(fd, request.data, request.len);
    if (written <= 0) return written < 0 ? errno : ENOSPC;
    request.data += written;
    request.len -= (size_t)written;
  }
  return 0;
}

/* FatFs denies both writing to a directory and creating a file on a full card. */
static panio_sd_fs_err_t open_error(int error) {
  struct stat entry;
  if (error == EACCES && stat(full_path, &entry) != 0 && errno == ENOENT) return PANIO_SD_NO_SPACE;
  return fs_error(error);
}

static panio_sd_fs_err_t write_file(void) {
  int fd = open(full_path, O_WRONLY | O_CREAT | (request.append ? O_APPEND : O_TRUNC), 0666);
  if (fd < 0) return open_error(errno);
  int error = write_all(fd);
  if (close(fd) != 0 && error == 0) error = errno;
  return fs_error(error);
}

static panio_sd_fs_err_t remove_entry(void) {
  return fs_error(unlink(full_path) == 0 ? 0 : errno);
}

static panio_sd_fs_err_t stat_entry(void) {
  struct stat entry;
  if (stat(full_path, &entry) != 0) return fs_error(errno);
  *request.out_is_dir = S_ISDIR(entry.st_mode);
  *request.out_size = S_ISDIR(entry.st_mode) ? 0 : (uint32_t)entry.st_size;
  return PANIO_SD_OK_ERR;
}

static panio_sd_fs_err_t make_directory(void) {
  if (mkdir(full_path, 0777) == 0) return PANIO_SD_OK_ERR;
  return errno == EACCES ? PANIO_SD_NO_SPACE : fs_error(errno);
}

/* ---- Worker ---- */

static void finish(panio_sd_fs_err_t err) {
  uint8_t core = request.core;
  uint8_t task_id = request.task_id;
  *request.out_err = err;
  busy = false;
  panio_esp32_push(core, (panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task_id});
}

/* A card that is pulled out during a transfer fails it before FatFs checks the status again. */
static panio_sd_fs_err_t run_request(void) {
  if (card_lost && request.run != mount_card) return PANIO_SD_NO_CARD;
  panio_sd_fs_err_t err = request.run();
  if (card == NULL) return err;
  if (err == PANIO_SD_IO_ERROR && sdmmc_get_status(card) != ESP_OK) err = PANIO_SD_NO_CARD;
  card_lost = err == PANIO_SD_NO_CARD;
  return err;
}

static void run_requests(void *context) {
  (void)context;
  for (;;) {
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    finish(run_request());
  }
}

static bool start_worker(void) {
  if (worker != NULL) return true;
  return xTaskCreate(run_requests, "panio_sd", WORKER_STACK, NULL, WORKER_PRIORITY, &worker) ==
         pdPASS;
}

static panio_err_t claim(request_t next) {
  if (atomic_exchange(&busy, true)) return PANIO_ERR_BUSY;
  if (!start_worker()) {
    busy = false;
    return PANIO_ERR_BUS;
  }
  request = next;
#if PANIO_CORES > 1
  request.core = panio_hal_core_id();
#endif
  return PANIO_OK;
}

static panio_err_t submit(const char *path, request_t next) {
  panio_err_t refused = claim(next);
  if (refused != PANIO_OK) return refused;
  if (card == NULL) finish(PANIO_SD_NOT_MOUNTED);
  else if (!normalize(path)) finish(PANIO_SD_INVALID);
  else xTaskNotifyGive(worker);
  return PANIO_OK;
}

/* ---- HAL ---- */

panio_err_t panio_hal_sd_mount_async(const panio_sd_cfg_t *cfg, uint8_t task_id,
                                     panio_sd_fs_err_t *out_err) {
  if (cfg == NULL || out_err == NULL) return PANIO_ERR_INVALID;
  panio_err_t refused = claim(
      (request_t){.run = mount_card, .cfg = *cfg, .task_id = task_id, .out_err = out_err});
  if (refused == PANIO_OK) xTaskNotifyGive(worker);
  return refused;
}

void panio_hal_sd_unmount(void) {
  while (atomic_exchange(&busy, true)) vTaskDelay(1);
  unmount_card();
  busy = false;
}

bool panio_hal_sd_is_mounted(void) { return card != NULL; }

panio_err_t panio_hal_sd_read_async(const char *path, uint32_t offset, uint8_t *buf, size_t cap,
                                    size_t *out_len, uint8_t task_id, panio_sd_fs_err_t *out_err) {
  if (path == NULL || out_len == NULL || out_err == NULL) return PANIO_ERR_INVALID;
  if (buf == NULL && cap > 0) return PANIO_ERR_INVALID;
  *out_len = 0;
  return submit(path, (request_t){.run = read_file,
                                  .offset = offset,
                                  .buf = buf,
                                  .len = cap,
                                  .out_len = out_len,
                                  .task_id = task_id,
                                  .out_err = out_err});
}

panio_err_t panio_hal_sd_write_async(const char *path, const uint8_t *data, size_t len, bool append,
                                     uint8_t task_id, panio_sd_fs_err_t *out_err) {
  if (path == NULL || out_err == NULL || (data == NULL && len > 0)) return PANIO_ERR_INVALID;
  return submit(path, (request_t){.run = write_file,
                                  .data = data,
                                  .len = len,
                                  .append = append,
                                  .task_id = task_id,
                                  .out_err = out_err});
}

panio_err_t panio_hal_sd_remove_async(const char *path, uint8_t task_id,
                                      panio_sd_fs_err_t *out_err) {
  if (path == NULL || out_err == NULL) return PANIO_ERR_INVALID;
  return submit(path,
                (request_t){.run = remove_entry, .task_id = task_id, .out_err = out_err});
}

panio_err_t panio_hal_sd_stat_async(const char *path, uint32_t *out_size, bool *out_is_dir,
                                    uint8_t task_id, panio_sd_fs_err_t *out_err) {
  if (path == NULL || out_size == NULL || out_is_dir == NULL || out_err == NULL)
    return PANIO_ERR_INVALID;
  *out_size = 0;
  *out_is_dir = false;
  return submit(path, (request_t){.run = stat_entry,
                                  .out_size = out_size,
                                  .out_is_dir = out_is_dir,
                                  .task_id = task_id,
                                  .out_err = out_err});
}

panio_err_t panio_hal_sd_mkdir_async(const char *path, uint8_t task_id,
                                     panio_sd_fs_err_t *out_err) {
  if (path == NULL || out_err == NULL) return PANIO_ERR_INVALID;
  return submit(path,
                (request_t){.run = make_directory, .task_id = task_id, .out_err = out_err});
}

#endif
