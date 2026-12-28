#ifndef PANIO_SD_SPI_H
#define PANIO_SD_SPI_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef enum {
  PANIO_SD_OK = 0,
  PANIO_SD_ERR_INVALID,
  PANIO_SD_ERR_NO_CARD,
  PANIO_SD_ERR_TIMEOUT,
  PANIO_SD_ERR_CRC,
  PANIO_SD_ERR_IO,
  PANIO_SD_ERR_WRITE_REJECTED,
  PANIO_SD_ERR_UNSUPPORTED
} panio_sd_err_t;

typedef enum {
  PANIO_SD_CARD_NONE = 0,
  PANIO_SD_CARD_SDSC_V1,
  PANIO_SD_CARD_SDSC_V2,
  PANIO_SD_CARD_SDHC
} panio_sd_card_type_t;

/* Serialize each call on the bus, including the final clock byte with CS high. */
typedef struct {
  void *ctx;
  void (*set_cs)(void *ctx, bool active); /* true drives CS low */
  void (*set_freq_hz)(void *ctx, uint32_t freq_hz); /* optional */
  /* NULL tx sends 0xff, NULL rx discards input. Both may be NULL. */
  bool (*transfer)(void *ctx, const uint8_t *tx, uint8_t *rx, size_t len);
  uint32_t (*now_ms)(void *ctx);
} panio_sd_spi_io_t;

typedef struct {
  panio_sd_spi_io_t io;
  uint32_t data_freq_hz;
  uint32_t sector_count;
  panio_sd_card_type_t card_type;
  bool initialized;
} panio_sd_spi_t;

uint8_t panio_sd_crc7(const uint8_t *data, size_t len);
uint16_t panio_sd_crc16_ccitt(const uint8_t *data, size_t len);

/* Data clock defaults to 12 MHz and is limited to 25 MHz in default-speed mode. */
panio_sd_err_t panio_sd_spi_init(panio_sd_spi_t *sd, const panio_sd_spi_io_t *io,
                                 uint32_t data_freq_hz);
void panio_sd_spi_deinit(panio_sd_spi_t *sd);

/* LBAs and counts are in 512-byte sectors. A failed operation may transfer a prefix. */
panio_sd_err_t panio_sd_spi_read_blocks(panio_sd_spi_t *sd, uint32_t lba, uint8_t *buf,
                                        uint32_t count);
panio_sd_err_t panio_sd_spi_write_blocks(panio_sd_spi_t *sd, uint32_t lba, const uint8_t *buf,
                                         uint32_t count);
panio_sd_err_t panio_sd_spi_sync(panio_sd_spi_t *sd);
/* False when the card leaves a command unanswered. A missing card looks ready to sync. */
bool panio_sd_spi_present(panio_sd_spi_t *sd);
uint32_t panio_sd_spi_sector_count(const panio_sd_spi_t *sd);

#endif
