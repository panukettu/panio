/* SD cards over SPI with the FatFs that TinyUSB bundles.
 *
 * An operation runs to its end on the core that starts it and wakes its task afterwards. Between
 * operations the card is deselected and the bus has the clock and mode of its other devices. */

#include "hal_rp2_internal.h"

#if defined(PANIO_USE_SD) && PANIO_USE_SD

#include <stdatomic.h>
#include <string.h>

#include "ff.h"
#include "diskio.h"
#include "hardware/dma.h"
#include "hardware/gpio.h"
#include "hardware/spi.h"
#include "panio_sd_spi.h"

#define BUSES 2
#define MIN_CLOCK_HZ 400000
#define MAX_PATH_BYTES 248 /* as on ESP32, with the leading slash */

_Static_assert(FF_VOLUMES == 1 && FF_LFN_UNICODE == 2, "FatFs must see ffconf.h of hal-rp2");

static struct {
  panio_sd_spi_t card;
  panio_sd_err_t init_err;
  spi_inst_t *spi;
  uint32_t data_hz;
  uint8_t cs;
} sd;

static struct {
  uint32_t cr0, cpsr; /* of the other devices */
  uint32_t clock_hz;
  bool taken;
} bus;

static atomic_bool busy;
static atomic_bool mounted;
static FATFS volume;
static FIL file;
static FILINFO info;
static char full_path[MAX_PATH_BYTES + 1];

/* ---- Bus ---- */

/* hal_rp2.c disarms the interrupt of its receive channel when a transfer is complete. */
static bool dma_active(const spi_hw_t *hw) {
  uint32_t armed = dma_hw->irq_ctrl[0].inte | dma_hw->irq_ctrl[1].inte;
  for (uint ch = 0; ch < NUM_DMA_CHANNELS; ch++) {
    if ((armed & (1u << ch)) && dma_hw->ch[ch].read_addr == (uintptr_t)&hw->dr) return true;
  }
  return false;
}

static void take_bus(void) {
  if (bus.taken) return;
  spi_hw_t *hw = spi_get_hw(sd.spi);
  while (dma_active(hw)) tight_loop_contents();
  if (!(hw->cr1 & SPI_SSPCR1_SSE_BITS)) spi_init(sd.spi, MIN_CLOCK_HZ);
  bus.cr0 = hw->cr0;
  bus.cpsr = hw->cpsr;
  bus.clock_hz = 0;
  bus.taken = true;
  spi_set_format(sd.spi, 8, SPI_CPOL_0, SPI_CPHA_0, SPI_MSB_FIRST);
}

static void release_bus(void) {
  if (!bus.taken) return;
  spi_hw_t *hw = spi_get_hw(sd.spi);
  hw_clear_bits(&hw->cr1, SPI_SSPCR1_SSE_BITS);
  hw->cr0 = bus.cr0;
  hw->cpsr = bus.cpsr;
  hw_set_bits(&hw->cr1, SPI_SSPCR1_SSE_BITS);
  bus.taken = false;
}

static void set_cs(void *ctx, bool active) {
  (void)ctx;
  gpio_put(sd.cs, !active);
}

static void set_freq_hz(void *ctx, uint32_t freq_hz) {
  (void)ctx;
  if (bus.clock_hz == freq_hz) return;
  spi_set_baudrate(sd.spi, freq_hz);
  bus.clock_hz = freq_hz;
}

static bool transfer(void *ctx, const uint8_t *tx, uint8_t *rx, size_t len) {
  (void)ctx;
  uint8_t discarded;
  if (tx != NULL && rx != NULL) spi_write_read_blocking(sd.spi, tx, rx, len);
  else if (tx != NULL) spi_write_blocking(sd.spi, tx, len);
  else if (rx != NULL) spi_read_blocking(sd.spi, 0xff, rx, len);
  else
    while (len-- > 0) spi_read_blocking(sd.spi, 0xff, &discarded, 1);
  return true;
}

static uint32_t now_ms(void *ctx) {
  (void)ctx;
  return panio_hal_now_ms();
}

static bool is_gpio(uint8_t pin) { return pin < NUM_BANK0_GPIOS && pin < 32; }

static bool spi_pin_ok(uint8_t index, uint8_t pin, uint role) {
  return is_gpio(pin) && ((pin >> 3) & 1u) == index && (pin & 3u) == role;
}

static bool config_ok(const panio_sd_cfg_t *cfg) {
  if (cfg->sdmmc || cfg->bus >= BUSES || !is_gpio(cfg->cs)) return false;
  if (cfg->cs == cfg->sck || cfg->cs == cfg->mosi || cfg->cs == cfg->miso) return false;
  return spi_pin_ok(cfg->bus, cfg->miso, 0) && spi_pin_ok(cfg->bus, cfg->sck, 2) &&
         spi_pin_ok(cfg->bus, cfg->mosi, 3);
}

/* The pull-ups keep CS high until it is driven and let a missing card read as 0xff. */
static void configure(const panio_sd_cfg_t *cfg) {
  uint32_t hz = cfg->freq_hz;
  sd.spi = SPI_INSTANCE(cfg->bus);
  sd.cs = cfg->cs;
  sd.data_hz = hz > 0 && hz < MIN_CLOCK_HZ ? MIN_CLOCK_HZ : hz;
  take_bus();
  panio_hal_gpio_configure(cfg->cs, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_UP);
  gpio_put(cfg->cs, true);
  gpio_set_dir(cfg->cs, GPIO_OUT);
  const uint8_t pins[] = {cfg->sck, cfg->mosi, cfg->miso};
  for (uint i = 0; i < 3; i++) {
    panio_hal_gpio_configure(pins[i], PANIO_GPIO_INPUT,
                             pins[i] == cfg->miso ? PANIO_GPIO_PULL_UP : PANIO_GPIO_PULL_NONE);
    gpio_set_function(pins[i], GPIO_FUNC_SPI);
  }
}

/* ---- FatFs disk ---- */

/* A card that was pulled out has to be mounted again. */
static DRESULT disk_result(panio_sd_err_t err) {
  if (err == PANIO_SD_OK) return RES_OK;
  if (!panio_sd_spi_present(&sd.card)) panio_sd_spi_deinit(&sd.card);
  return RES_ERROR;
}

DSTATUS disk_status(BYTE drive) {
  (void)drive;
  return sd.card.initialized ? 0 : STA_NOINIT;
}

/* FatFs also calls this when an operation finds no card. */
DSTATUS disk_initialize(BYTE drive) {
  if (mounted) return STA_NOINIT;
  const panio_sd_spi_io_t io = {
      .set_cs = set_cs, .set_freq_hz = set_freq_hz, .transfer = transfer, .now_ms = now_ms};
  sd.init_err = panio_sd_spi_init(&sd.card, &io, sd.data_hz);
  return disk_status(drive);
}

DRESULT disk_read(BYTE drive, BYTE *buf, LBA_t sector, UINT count) {
  (void)drive;
  return disk_result(panio_sd_spi_read_blocks(&sd.card, sector, buf, count));
}

DRESULT disk_write(BYTE drive, const BYTE *buf, LBA_t sector, UINT count) {
  (void)drive;
  return disk_result(panio_sd_spi_write_blocks(&sd.card, sector, buf, count));
}

DRESULT disk_ioctl(BYTE drive, BYTE cmd, void *buf) {
  (void)drive, (void)buf;
  return cmd == CTRL_SYNC ? disk_result(panio_sd_spi_sync(&sd.card)) : RES_PARERR;
}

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
  size_t used = 0;
  for (path += strspn(path, "/"); *path != '\0'; path += strspn(path, "/")) {
    size_t len = strcspn(path, "/");
    if (used + 1 + len > MAX_PATH_BYTES || !name_ok(path, len)) return false;
    full_path[used] = '/';
    memcpy(&full_path[used + 1], path, len);
    used += 1 + len;
    path += len;
  }
  full_path[used] = '\0';
  return used > 0;
}

/* Without a card, FatFs reports whatever it was doing. A card that fails to start is not missing. */
static panio_sd_fs_err_t card_error(void) {
  bool failed = sd.init_err != PANIO_SD_OK && sd.init_err != PANIO_SD_ERR_NO_CARD;
  return failed ? PANIO_SD_IO_ERROR : PANIO_SD_NO_CARD;
}

static panio_sd_fs_err_t fs_error(FRESULT result) {
  if (result != FR_OK && !sd.card.initialized) return card_error();
  switch (result) {
    case FR_OK: return PANIO_SD_OK_ERR;
    case FR_NO_FILE:
    case FR_NO_PATH: return PANIO_SD_NOT_FOUND;
    case FR_EXIST: return PANIO_SD_EXISTS;
    case FR_NOT_ENABLED: return PANIO_SD_NOT_MOUNTED;
    case FR_DENIED:
    case FR_INVALID_NAME:
    case FR_INVALID_DRIVE:
    case FR_INVALID_PARAMETER:
    case FR_WRITE_PROTECTED: return PANIO_SD_INVALID;
    default: return PANIO_SD_IO_ERROR;
  }
}

/* ---- Operations ---- */

static void unmount_card(void) {
  if (sd.spi == NULL) return;
  mounted = false;
  take_bus();
  f_mount(NULL, "", 0);
  panio_sd_spi_deinit(&sd.card);
  release_bus();
}

static panio_sd_fs_err_t mount_card(const panio_sd_cfg_t *cfg) {
  unmount_card();
  if (!config_ok(cfg)) return PANIO_SD_INVALID;
  configure(cfg);
  panio_sd_fs_err_t err = fs_error(f_mount(&volume, "", 1));
  if (err != PANIO_SD_OK_ERR) unmount_card();
  else mounted = true;
  return err;
}

static panio_sd_fs_err_t read_file(uint32_t offset, uint8_t *buf, size_t cap, size_t *out_len) {
  UINT len = 0;
  FRESULT result = f_open(&file, full_path, FA_READ);
  if (result != FR_OK) return fs_error(result);
  result = f_lseek(&file, offset);
  if (result == FR_OK) result = f_read(&file, buf, cap, &len);
  f_close(&file);
  if (result == FR_OK) *out_len = len;
  return fs_error(result);
}

/* FatFs denies both writing to a directory and creating a file on a full card. */
static panio_sd_fs_err_t write_file(const uint8_t *data, size_t len, bool append) {
  UINT written = 0;
  FRESULT result = f_open(&file, full_path, FA_WRITE | (append ? FA_OPEN_APPEND : FA_CREATE_ALWAYS));
  if (result == FR_DENIED && f_stat(full_path, NULL) == FR_NO_FILE) return PANIO_SD_NO_SPACE;
  if (result != FR_OK) return fs_error(result);
  result = f_write(&file, data, len, &written);
  FRESULT closed = f_close(&file);
  if (result == FR_OK) result = closed;
  if (result == FR_OK && written < len) return PANIO_SD_NO_SPACE;
  return fs_error(result);
}

static panio_sd_fs_err_t stat_entry(uint32_t *out_size, bool *out_is_dir) {
  FRESULT result = f_stat(full_path, &info);
  if (result != FR_OK) return fs_error(result);
  *out_size = info.fsize;
  *out_is_dir = (info.fattrib & AM_DIR) != 0;
  return PANIO_SD_OK_ERR;
}

static panio_sd_fs_err_t make_directory(void) {
  FRESULT result = f_mkdir(full_path);
  return result == FR_DENIED ? PANIO_SD_NO_SPACE : fs_error(result);
}

/* ---- HAL ---- */

static bool claim(void) { return !atomic_exchange(&busy, true); }

static panio_sd_fs_err_t begin(const char *path) {
  if (!mounted) return PANIO_SD_NOT_MOUNTED;
  if (!normalize(path)) return PANIO_SD_INVALID;
  take_bus();
  return PANIO_SD_OK_ERR;
}

static panio_err_t finish(uint8_t task_id, panio_sd_fs_err_t *out_err, panio_sd_fs_err_t err) {
  release_bus();
  busy = false;
  *out_err = err;
  panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task_id});
  return PANIO_OK;
}

panio_err_t panio_hal_sd_mount_async(const panio_sd_cfg_t *cfg, uint8_t task_id,
                                     panio_sd_fs_err_t *out_err) {
  if (cfg == NULL || out_err == NULL) return PANIO_ERR_INVALID;
  if (!claim()) return PANIO_ERR_BUSY;
  return finish(task_id, out_err, mount_card(cfg));
}

void panio_hal_sd_unmount(void) {
  while (!claim()) tight_loop_contents();
  unmount_card();
  busy = false;
}

bool panio_hal_sd_is_mounted(void) { return mounted; }

panio_err_t panio_hal_sd_read_async(const char *path, uint32_t offset, uint8_t *buf, size_t cap,
                                    size_t *out_len, uint8_t task_id, panio_sd_fs_err_t *out_err) {
  if (path == NULL || out_len == NULL || out_err == NULL) return PANIO_ERR_INVALID;
  if (buf == NULL && cap > 0) return PANIO_ERR_INVALID;
  if (!claim()) return PANIO_ERR_BUSY;
  *out_len = 0;
  panio_sd_fs_err_t err = begin(path);
  if (err == PANIO_SD_OK_ERR) err = read_file(offset, buf, cap, out_len);
  return finish(task_id, out_err, err);
}

panio_err_t panio_hal_sd_write_async(const char *path, const uint8_t *data, size_t len, bool append,
                                     uint8_t task_id, panio_sd_fs_err_t *out_err) {
  if (path == NULL || out_err == NULL || (data == NULL && len > 0)) return PANIO_ERR_INVALID;
  if (!claim()) return PANIO_ERR_BUSY;
  panio_sd_fs_err_t err = begin(path);
  if (err == PANIO_SD_OK_ERR) err = write_file(data, len, append);
  return finish(task_id, out_err, err);
}

panio_err_t panio_hal_sd_remove_async(const char *path, uint8_t task_id,
                                      panio_sd_fs_err_t *out_err) {
  if (path == NULL || out_err == NULL) return PANIO_ERR_INVALID;
  if (!claim()) return PANIO_ERR_BUSY;
  panio_sd_fs_err_t err = begin(path);
  if (err == PANIO_SD_OK_ERR) err = fs_error(f_unlink(full_path));
  return finish(task_id, out_err, err);
}

panio_err_t panio_hal_sd_stat_async(const char *path, uint32_t *out_size, bool *out_is_dir,
                                    uint8_t task_id, panio_sd_fs_err_t *out_err) {
  if (path == NULL || out_size == NULL || out_is_dir == NULL || out_err == NULL)
    return PANIO_ERR_INVALID;
  if (!claim()) return PANIO_ERR_BUSY;
  *out_size = 0;
  *out_is_dir = false;
  panio_sd_fs_err_t err = begin(path);
  if (err == PANIO_SD_OK_ERR) err = stat_entry(out_size, out_is_dir);
  return finish(task_id, out_err, err);
}

panio_err_t panio_hal_sd_mkdir_async(const char *path, uint8_t task_id,
                                     panio_sd_fs_err_t *out_err) {
  if (path == NULL || out_err == NULL) return PANIO_ERR_INVALID;
  if (!claim()) return PANIO_ERR_BUSY;
  panio_sd_fs_err_t err = begin(path);
  if (err == PANIO_SD_OK_ERR) err = make_directory();
  return finish(task_id, out_err, err);
}

#endif
