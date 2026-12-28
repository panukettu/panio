#include "panio_sd_spi.h"

enum {
  GO_IDLE = 0,
  SEND_IF_COND = 8,
  SEND_CSD = 9,
  STOP_TRANSMISSION = 12,
  SEND_STATUS = 13,
  SET_BLOCKLEN = 16,
  READ_SINGLE = 17,
  READ_MULTIPLE = 18,
  WRITE_SINGLE = 24,
  WRITE_MULTIPLE = 25,
  SD_SEND_OP_COND = 41,
  APP_CMD = 55,
  READ_OCR = 58,
  CRC_ON_OFF = 59
};

enum { SECTOR_SIZE = 512, READY_MS = 500, INIT_MS = 1000 };

uint8_t panio_sd_crc7(const uint8_t *data, size_t len) {
  uint8_t crc = 0;
  for (size_t i = 0; i < len; ++i) {
    crc ^= data[i];
    for (unsigned bit = 0; bit < 8; ++bit)
      crc = (uint8_t)((crc << 1) ^ ((crc & 0x80) ? 0x12 : 0));
  }
  return crc | 1;
}

uint16_t panio_sd_crc16_ccitt(const uint8_t *data, size_t len) {
  uint16_t crc = 0;
  for (size_t i = 0; i < len; ++i) {
    crc ^= (uint16_t)data[i] << 8;
    for (unsigned bit = 0; bit < 8; ++bit)
      crc = (uint16_t)((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0));
  }
  return crc;
}

static uint32_t now(const panio_sd_spi_t *sd) {
  return sd->io.now_ms(sd->io.ctx);
}

static bool transfer(panio_sd_spi_t *sd, const uint8_t *tx, uint8_t *rx, size_t len) {
  return sd->io.transfer(sd->io.ctx, tx, rx, len);
}

static panio_sd_err_t deselect(panio_sd_spi_t *sd, panio_sd_err_t result) {
  sd->io.set_cs(sd->io.ctx, false);
  return transfer(sd, NULL, NULL, 1) ? result : PANIO_SD_ERR_IO;
}

static panio_sd_err_t wait_ready(panio_sd_spi_t *sd) {
  uint32_t start = now(sd);
  do {
    uint8_t byte;
    if (!transfer(sd, NULL, &byte, 1)) return PANIO_SD_ERR_IO;
    if (byte == 0xff) return PANIO_SD_OK;
  } while ((uint32_t)(now(sd) - start) < READY_MS);
  return PANIO_SD_ERR_TIMEOUT;
}

static panio_sd_err_t select_card(panio_sd_spi_t *sd) {
  if (sd->initialized && sd->io.set_freq_hz) sd->io.set_freq_hz(sd->io.ctx, sd->data_freq_hz);
  sd->io.set_cs(sd->io.ctx, true);
  if (!transfer(sd, NULL, NULL, 1)) return PANIO_SD_ERR_IO;
  return wait_ready(sd);
}

static panio_sd_err_t command(panio_sd_spi_t *sd, uint8_t cmd, uint32_t arg, uint8_t *r1) {
  uint8_t frame[6] = {0x40 | cmd, (uint8_t)(arg >> 24), (uint8_t)(arg >> 16),
                      (uint8_t)(arg >> 8), (uint8_t)arg, 0};
  frame[5] = panio_sd_crc7(frame, 5);
  if (!transfer(sd, frame, NULL, sizeof frame)) return PANIO_SD_ERR_IO;
  if (cmd == STOP_TRANSMISSION && !transfer(sd, NULL, NULL, 1)) return PANIO_SD_ERR_IO;
  for (unsigned i = 0; i < 10; ++i) {
    if (!transfer(sd, NULL, r1, 1)) return PANIO_SD_ERR_IO;
    if (!(*r1 & 0x80)) return (*r1 & 0x08) ? PANIO_SD_ERR_CRC : PANIO_SD_OK;
  }
  return PANIO_SD_ERR_TIMEOUT;
}

static panio_sd_err_t control(panio_sd_spi_t *sd, uint8_t cmd, uint32_t arg, uint8_t *r1,
                              uint8_t *extra) {
  panio_sd_err_t err = PANIO_SD_OK;
  if (cmd == GO_IDLE)
    sd->io.set_cs(sd->io.ctx, true);
  else
    err = select_card(sd);
  if (!err) err = command(sd, cmd, arg, r1);
  if (!err && extra && *r1 <= 1 && !transfer(sd, NULL, extra, 4)) err = PANIO_SD_ERR_IO;
  return deselect(sd, err);
}

static panio_sd_err_t reset_card(panio_sd_spi_t *sd) {
  if (sd->io.set_freq_hz) sd->io.set_freq_hz(sd->io.ctx, 400000u);
  sd->io.set_cs(sd->io.ctx, false);
  if (!transfer(sd, NULL, NULL, 10)) return PANIO_SD_ERR_IO;
  uint32_t start = now(sd);
  for (unsigned i = 0; i < 5; ++i) {
    uint8_t r1;
    panio_sd_err_t err = control(sd, GO_IDLE, 0, &r1, NULL);
    if (err == PANIO_SD_ERR_IO) return err;
    if (!err && r1 == 1) return PANIO_SD_OK;
    if ((uint32_t)(now(sd) - start) >= INIT_MS) break;
  }
  return PANIO_SD_ERR_NO_CARD;
}

static panio_sd_err_t activate(panio_sd_spi_t *sd, uint32_t arg) {
  uint32_t start = now(sd);
  do {
    uint8_t r1;
    panio_sd_err_t err = control(sd, APP_CMD, 0, &r1, NULL);
    if (err) return err;
    if (r1 > 1) return PANIO_SD_ERR_UNSUPPORTED;
    err = control(sd, SD_SEND_OP_COND, arg, &r1, NULL);
    if (err) return err;
    if (r1 == 0) return PANIO_SD_OK;
    if (r1 != 1) return PANIO_SD_ERR_UNSUPPORTED;
  } while ((uint32_t)(now(sd) - start) < INIT_MS);
  return PANIO_SD_ERR_TIMEOUT;
}

static panio_sd_err_t configure(panio_sd_spi_t *sd, uint8_t cmd, uint32_t arg) {
  uint8_t r1;
  panio_sd_err_t err = control(sd, cmd, arg, &r1, NULL);
  if (err) return err;
  return r1 ? PANIO_SD_ERR_UNSUPPORTED : PANIO_SD_OK;
}

static panio_sd_err_t identify(panio_sd_spi_t *sd) {
  uint8_t r1, response[4];
  panio_sd_err_t err = control(sd, SEND_IF_COND, 0x1aa, &r1, response);
  if (err) return err;
  if (r1 == 1) {
    if ((response[2] & 15) != 1 || response[3] != 0xaa) return PANIO_SD_ERR_UNSUPPORTED;
    err = activate(sd, 0x40000000u);
    if (err) return err;
    err = control(sd, READ_OCR, 0, &r1, response);
    if (err) return err;
    if (r1 || !(response[0] & 0x80)) return PANIO_SD_ERR_UNSUPPORTED;
    sd->card_type = (response[0] & 0x40) ? PANIO_SD_CARD_SDHC : PANIO_SD_CARD_SDSC_V2;
  } else if (r1 & 4) {
    err = activate(sd, 0);
    if (err) return err;
    sd->card_type = PANIO_SD_CARD_SDSC_V1;
  } else {
    return PANIO_SD_ERR_UNSUPPORTED;
  }
  if (sd->card_type == PANIO_SD_CARD_SDHC) return PANIO_SD_OK;
  return configure(sd, SET_BLOCKLEN, SECTOR_SIZE);
}

static uint32_t parse_csd(const uint8_t *csd) {
  unsigned structure = csd[0] >> 6;
  if (structure == 1) {
    uint32_t size = ((uint32_t)(csd[7] & 0x3f) << 16) | ((uint32_t)csd[8] << 8) | csd[9];
    if (size >= UINT32_MAX / 1024u) return 0;
    return (size + 1u) * 1024u;
  }
  unsigned read_len = csd[5] & 15;
  if (structure != 0 || read_len < 9 || read_len > 11) return 0;
  uint32_t size = ((csd[6] & 3u) << 10) | ((uint32_t)csd[7] << 2) | (csd[8] >> 6);
  unsigned mult = ((csd[9] & 3u) << 1) | (csd[10] >> 7);
  return (size + 1u) << (mult + 2u + read_len - 9u);
}

static panio_sd_err_t begin_data(panio_sd_spi_t *sd, uint8_t cmd, uint32_t arg) {
  uint8_t r1;
  panio_sd_err_t err = select_card(sd);
  if (!err) err = command(sd, cmd, arg, &r1);
  if (err) return err;
  return r1 ? PANIO_SD_ERR_IO : PANIO_SD_OK;
}

static panio_sd_err_t receive_data(panio_sd_spi_t *sd, uint8_t *buf, size_t len) {
  uint32_t start = now(sd);
  do {
    uint8_t token;
    if (!transfer(sd, NULL, &token, 1)) return PANIO_SD_ERR_IO;
    if (token == 0xff) continue;
    if (token != 0xfe) return PANIO_SD_ERR_IO;
    uint8_t crc[2];
    if (!transfer(sd, NULL, buf, len) || !transfer(sd, NULL, crc, 2)) return PANIO_SD_ERR_IO;
    uint16_t expected = (uint16_t)(crc[0] << 8 | crc[1]);
    return panio_sd_crc16_ccitt(buf, len) == expected ? PANIO_SD_OK : PANIO_SD_ERR_CRC;
  } while ((uint32_t)(now(sd) - start) < READY_MS);
  return PANIO_SD_ERR_TIMEOUT;
}

static panio_sd_err_t read_capacity(panio_sd_spi_t *sd) {
  uint8_t csd[16];
  panio_sd_err_t err = begin_data(sd, SEND_CSD, 0);
  if (!err) err = receive_data(sd, csd, sizeof csd);
  err = deselect(sd, err);
  if (err) return err;
  sd->sector_count = parse_csd(csd);
  return sd->sector_count ? PANIO_SD_OK : PANIO_SD_ERR_UNSUPPORTED;
}

panio_sd_err_t panio_sd_spi_init(panio_sd_spi_t *sd, const panio_sd_spi_io_t *io,
                                 uint32_t data_freq_hz) {
  if (!sd) return PANIO_SD_ERR_INVALID;
  if (!io || !io->set_cs || !io->transfer || !io->now_ms) {
    *sd = (panio_sd_spi_t){0};
    return PANIO_SD_ERR_INVALID;
  }
  if (!data_freq_hz) data_freq_hz = 12000000u;
  if (data_freq_hz > 25000000u) data_freq_hz = 25000000u;
  *sd = (panio_sd_spi_t){.io = *io, .data_freq_hz = data_freq_hz};
  panio_sd_err_t err = reset_card(sd);
  if (!err) err = identify(sd);
  if (!err) err = configure(sd, CRC_ON_OFF, 1);
  if (!err) err = read_capacity(sd);
  if (err) {
    sd->card_type = PANIO_SD_CARD_NONE;
    return err;
  }
  if (sd->io.set_freq_hz) sd->io.set_freq_hz(sd->io.ctx, data_freq_hz);
  sd->initialized = true;
  return PANIO_SD_OK;
}

void panio_sd_spi_deinit(panio_sd_spi_t *sd) {
  if (!sd) return;
  if (sd->initialized) deselect(sd, PANIO_SD_OK);
  *sd = (panio_sd_spi_t){0};
}

uint32_t panio_sd_spi_sector_count(const panio_sd_spi_t *sd) {
  return sd && sd->initialized ? sd->sector_count : 0;
}

static bool block_address(const panio_sd_spi_t *sd, uint32_t lba, const void *buf,
                          uint32_t count, uint32_t *address) {
  uint32_t sectors = panio_sd_spi_sector_count(sd);
  if (!buf || !count || lba > sectors || count > sectors - lba) return false;
#if SIZE_MAX <= UINT32_MAX
  if (count > SIZE_MAX / SECTOR_SIZE) return false;
#endif
  if (sd->card_type == PANIO_SD_CARD_SDHC) {
    *address = lba;
  } else {
    uint32_t last = UINT32_MAX / SECTOR_SIZE;
    if (lba > last || count - 1u > last - lba) return false;
    *address = lba * SECTOR_SIZE;
  }
  return true;
}

static panio_sd_err_t stop_transmission(panio_sd_spi_t *sd) {
  uint8_t r1;
  panio_sd_err_t err = command(sd, STOP_TRANSMISSION, 0, &r1);
  if (err) return err;
  if (r1) return PANIO_SD_ERR_IO;
  return wait_ready(sd);
}

panio_sd_err_t panio_sd_spi_read_blocks(panio_sd_spi_t *sd, uint32_t lba, uint8_t *buf,
                                        uint32_t count) {
  uint32_t address;
  if (!block_address(sd, lba, buf, count, &address)) return PANIO_SD_ERR_INVALID;
  bool multi = count > 1;
  panio_sd_err_t err = begin_data(sd, multi ? READ_MULTIPLE : READ_SINGLE, address);
  if (err) return deselect(sd, err);
  for (uint32_t i = 0; i < count; ++i) {
    err = receive_data(sd, buf, SECTOR_SIZE);
    if (err) break;
    buf += SECTOR_SIZE;
  }
  if (multi) {
    panio_sd_err_t stop = stop_transmission(sd);
    if (!err) err = stop;
  }
  return deselect(sd, err);
}

static panio_sd_err_t send_block(panio_sd_spi_t *sd, uint8_t token, const uint8_t *buf) {
  uint16_t crc = panio_sd_crc16_ccitt(buf, SECTOR_SIZE);
  uint8_t trailer[2] = {(uint8_t)(crc >> 8), (uint8_t)crc};
  uint8_t response;
  if (!transfer(sd, NULL, NULL, 1) || !transfer(sd, &token, NULL, 1) ||
      !transfer(sd, buf, NULL, SECTOR_SIZE) || !transfer(sd, trailer, NULL, 2) ||
      !transfer(sd, NULL, &response, 1))
    return PANIO_SD_ERR_IO;
  panio_sd_err_t err = wait_ready(sd);
  if (err) return err;
  switch (response & 0x1f) {
    case 0x05: return PANIO_SD_OK;
    case 0x0b: return PANIO_SD_ERR_CRC;
    default: return PANIO_SD_ERR_WRITE_REJECTED;
  }
}

static panio_sd_err_t stop_write(panio_sd_spi_t *sd) {
  uint8_t stop[2] = {0xfd, 0xff};
  if (!transfer(sd, stop, NULL, sizeof stop)) return PANIO_SD_ERR_IO;
  return wait_ready(sd);
}

static panio_sd_err_t write_status(panio_sd_spi_t *sd) {
  uint8_t r1, r2;
  panio_sd_err_t err = command(sd, SEND_STATUS, 0, &r1);
  /* Even an R1 with the CRC flag has a second status byte. */
  if (err && err != PANIO_SD_ERR_CRC) return err;
  if (!transfer(sd, NULL, &r2, 1)) return PANIO_SD_ERR_IO;
  return r1 || r2 ? PANIO_SD_ERR_WRITE_REJECTED : PANIO_SD_OK;
}

panio_sd_err_t panio_sd_spi_write_blocks(panio_sd_spi_t *sd, uint32_t lba, const uint8_t *buf,
                                         uint32_t count) {
  uint32_t address;
  if (!block_address(sd, lba, buf, count, &address)) return PANIO_SD_ERR_INVALID;
  bool multi = count > 1;
  panio_sd_err_t err = begin_data(sd, multi ? WRITE_MULTIPLE : WRITE_SINGLE, address);
  if (err) return deselect(sd, err);
  for (uint32_t i = 0; i < count; ++i) {
    err = send_block(sd, multi ? 0xfc : 0xfe, buf);
    if (err) break;
    buf += SECTOR_SIZE;
  }
  if (multi && !err)
    err = stop_write(sd);
  else if (multi && (err == PANIO_SD_ERR_CRC || err == PANIO_SD_ERR_WRITE_REJECTED))
    (void)stop_transmission(sd);
  if (!err) err = write_status(sd);
  return deselect(sd, err);
}

panio_sd_err_t panio_sd_spi_sync(panio_sd_spi_t *sd) {
  if (!sd || !sd->initialized) return PANIO_SD_ERR_INVALID;
  return deselect(sd, select_card(sd));
}

bool panio_sd_spi_present(panio_sd_spi_t *sd) {
  if (!sd || !sd->initialized) return false;
  bool silent = !select_card(sd) && write_status(sd) == PANIO_SD_ERR_TIMEOUT;
  deselect(sd, PANIO_SD_OK);
  return !silent;
}
