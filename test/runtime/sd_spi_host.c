#include "panio_sd_spi.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

enum { BLOCK = 512, HC_SECTORS = 76355584, SC_SECTORS = 704000 };

typedef enum {
  NORMAL, ABSENT, BAD_ECHO, BAD_VOLTAGE, NEVER_READY, REJECT_APP, NO_TOKEN,
  BAD_CRC, REJECT_WRITE, BUS_ERROR, RELEASE_ERROR, STALLED_WRITE, BROKEN_PACKET,
  RESET_CRC, OCR_BUSY, STATUS_IO, REJECT_CRC, FLIPPED_BIT, PULLED
} fault_t;

typedef struct {
  uint32_t lba;
  uint8_t bytes[BLOCK];
} sector_t;

typedef struct {
  panio_sd_card_type_t type;
  fault_t fault;
  uint32_t ms, hz, lba;
  bool selected, ready, idle, app, block_len_set, crc_on;
  unsigned high_bytes, busy, polls, commands[64], stops;
  uint16_t status;
  uint8_t csd[16], cmd[6], stream;
  size_t cmd_len;
  uint8_t reply[BLOCK + 4];
  size_t pos, end;
  bool writing;
  uint8_t packet[BLOCK + 2];
  size_t received;
  sector_t sectors[16];
  size_t used;
  unsigned flip;    /* bit of each data packet that FLIPPED_BIT inverts */
  unsigned pull_in; /* bytes until the card is PULLED */
} card_t;

static card_t card_for(panio_sd_card_type_t type) {
  card_t card = {.type = type, .idle = true};
  if (type == PANIO_SD_CARD_SDHC) {
    card.csd[0] = 0x40;
    card.csd[5] = 9;
    card.csd[7] = 1;
    card.csd[8] = 0x23;
    card.csd[9] = 0x45;
  } else {
    card.csd[5] = 10;
    card.csd[6] = 2;
    card.csd[7] = 0xaf;
    card.csd[8] = 0x40;
    card.csd[9] = 2;
    card.csd[10] = 0x80;
  }
  return card;
}

static uint8_t *sector(card_t *c, uint32_t lba) {
  assert(lba < (uint32_t)(c->type == PANIO_SD_CARD_SDHC ? HC_SECTORS : SC_SECTORS));
  for (size_t i = 0; i < c->used; ++i)
    if (c->sectors[i].lba == lba) return c->sectors[i].bytes;
  assert(c->used < sizeof c->sectors / sizeof c->sectors[0]);
  c->sectors[c->used].lba = lba;
  return c->sectors[c->used++].bytes;
}

static void push(card_t *c, uint8_t byte) {
  assert(c->end < sizeof c->reply);
  c->reply[c->end++] = byte;
}

/* Divide the complete wire packet, including its CRC, independently of the driver. */
static uint32_t residue(const uint8_t *bytes, size_t len, unsigned bits, uint32_t polynomial) {
  uint32_t value = 0;
  for (size_t i = 0; i < len; ++i) {
    for (unsigned mask = 0x80; mask; mask >>= 1) {
      value = (value << 1) | ((bytes[i] & mask) != 0);
      if (value & (1u << bits)) value ^= polynomial;
    }
  }
  return value;
}

/* The trailing bytes are dummies until CMD59 turns the CRC on. */
static void data_packet(card_t *c, const uint8_t *data, size_t len) {
  push(c, 0xff);
  push(c, 0xfe);
  uint8_t *packet = c->reply + c->end;
  for (size_t i = 0; i < len; ++i) push(c, data[i]);
  push(c, 0);
  push(c, 0);
  uint32_t crc = c->crc_on ? residue(packet, len + 2, 16, 0x11021) : 0xffff;
  packet[len] = (uint8_t)(crc >> 8);
  packet[len + 1] = (uint8_t)crc;
  if (c->fault == FLIPPED_BIT) packet[c->flip / 8] ^= (uint8_t)(0x80u >> c->flip % 8);
}

static void respond(card_t *c, uint8_t status) {
  push(c, 0xff);
  push(c, status);
}

static void interface_condition(card_t *c) {
  if (c->type == PANIO_SD_CARD_SDSC_V1) {
    respond(c, 5);
    return;
  }
  respond(c, 1);
  push(c, 0);
  push(c, 0);
  push(c, c->fault == BAD_VOLTAGE ? 2 : 1);
  push(c, c->fault == BAD_ECHO ? 0xab : 0xaa);
}

static void init_command(card_t *c, unsigned index, uint32_t arg) {
  assert(c->hz == 400000);
  switch (index) {
    case 0:
      assert(arg == 0 && c->cmd[5] == 0x95);
      c->idle = true;
      c->crc_on = false;
      if (c->fault == RESET_CRC && c->commands[0] == 1) respond(c, 0x09);
      if (c->fault != ABSENT && c->commands[0] > 1) respond(c, 1);
      break;
    case 8:
      assert(c->idle && arg == 0x1aa && c->cmd[5] == 0x87);
      interface_condition(c);
      break;
    case 55:
      assert(c->idle && arg == 0 && !c->app);
      c->app = true;
      respond(c, 1);
      break;
    case 41:
      assert(c->app && c->idle);
      assert(arg == (c->type == PANIO_SD_CARD_SDSC_V1 ? 0 : 0x40000000u));
      c->app = false;
      c->idle = ++c->polls < 3 || c->fault == NEVER_READY;
      respond(c, c->fault == REJECT_APP ? 5 : c->idle);
      break;
    case 58:
      assert(!c->idle && arg == 0 && c->type != PANIO_SD_CARD_SDSC_V1);
      respond(c, 0);
      push(c, (c->fault == OCR_BUSY ? 0 : 0x80) | (c->type == PANIO_SD_CARD_SDHC ? 0x40 : 0));
      push(c, 0xff);
      push(c, 0x80);
      push(c, 0);
      break;
    case 59:
      assert(!c->idle && arg == 1);
      c->crc_on = c->fault != REJECT_CRC;
      respond(c, c->crc_on ? 0 : 4);
      break;
    default:
      assert(index == 16 && !c->idle && arg == BLOCK && c->type != PANIO_SD_CARD_SDHC);
      c->block_len_set = true;
      respond(c, 0);
  }
}

static void program_busy(card_t *c) {
  c->busy = c->fault == STALLED_WRITE ? 2000 : 4;
  c->ready = false;
}

static void command(card_t *c) {
  const uint8_t *p = c->cmd;
  unsigned index = p[0] & 63;
  uint32_t arg = (uint32_t)p[1] << 24 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 8 | p[4];
  assert((p[5] & 1) && residue(p, 6, 7, 0x89) == 1);
  assert(index == 0 || c->ready);
  c->commands[index]++;
  c->cmd_len = 0;
  if (c->idle || index == 0 || index == 16 || index == 58 || index == 59) {
    init_command(c, index, arg);
    return;
  }
  assert(c->block_len_set || c->type == PANIO_SD_CARD_SDHC);
  if (index == 12) {
    assert((c->stream == 18 || c->stream == 25) && arg == 0);
    c->stream = 0;
    push(c, 0x04); /* Stuff byte looks like an illegal-command response. */
    push(c, 0);
    program_busy(c);
    return;
  }
  assert(!c->stream);
  if (index == 13) {
    assert(arg == 0);
    respond(c, (uint8_t)(c->status >> 8));
    push(c, (uint8_t)c->status);
    return;
  }
  respond(c, 0);
  if (index == 9) {
    assert(arg == 0 && c->hz == 400000);
    if (c->fault != NO_TOKEN) data_packet(c, c->csd, sizeof c->csd);
  } else {
    assert(index == 17 || index == 18 || index == 24 || index == 25);
    uint32_t unit = c->type == PANIO_SD_CARD_SDHC ? 1 : BLOCK;
    assert(arg % unit == 0);
    c->lba = arg / unit;
    c->stream = (uint8_t)index;
  }
}

static void receive_data(card_t *c, uint8_t byte) {
  c->packet[c->received++] = byte;
  if (c->received != sizeof c->packet) return;
  assert(residue(c->packet, sizeof c->packet, 16, 0x11021) == 0);
  uint8_t response = 0x05;
  if (c->fault == BAD_CRC) response = 0x0b;
  if (c->fault == REJECT_WRITE) response = 0x0d;
  if (response == 5) memcpy(sector(c, c->lba++), c->packet, BLOCK);
  push(c, 0xe0 | response);
  c->writing = false;
  if (c->stream == 24) c->stream = 0;
  program_busy(c);
}

static void write_token(card_t *c, uint8_t byte) {
  assert(c->ready);
  if (byte == 0xfd) {
    assert(c->stream == 25);
    c->stream = 0;
    c->stops++;
    push(c, 0xff);
    program_busy(c);
  } else {
    assert(byte == (c->stream == 24 ? 0xfe : 0xfc));
    c->writing = true;
    c->received = 0;
  }
}

static uint8_t exchange(card_t *c, uint8_t byte) {
  if (!c->selected) {
    assert(byte == 0xff);
    c->high_bytes++;
    return 0xff;
  }
  if (c->pull_in && --c->pull_in == 0) c->fault = PULLED;
  if (c->fault == PULLED) return 0xff;
  if (c->pos < c->end) {
    assert(byte == 0xff);
    uint8_t result = c->reply[c->pos++];
    if (c->pos == c->end) c->pos = c->end = 0;
    return result;
  }
  if (c->busy) {
    assert(byte == 0xff);
    c->busy--;
    return 0;
  }
  if (c->writing) {
    receive_data(c, byte);
  } else if (c->cmd_len || (byte & 0xc0) == 0x40) {
    c->cmd[c->cmd_len++] = byte;
    if (c->cmd_len == sizeof c->cmd) command(c);
  } else if (byte != 0xff) {
    assert(c->stream == 24 || c->stream == 25);
    write_token(c, byte);
  } else if (c->stream == 17 || c->stream == 18) {
    if (c->fault != NO_TOKEN) {
      data_packet(c, sector(c, c->lba++), BLOCK);
      if (c->stream == 17) c->stream = 0;
      return c->reply[c->pos++];
    }
  } else {
    c->ready = true;
  }
  return 0xff;
}

static void released(const card_t *c) {
  assert(!c->selected && c->high_bytes >= 1);
}

static void set_cs(void *ctx, bool active) {
  card_t *c = ctx;
  if (active) {
    released(c);
    if (!c->commands[0]) assert(c->high_bytes >= 10);
    c->ready = false;
  } else if (c->selected && c->fault != PULLED) {
    assert(!c->cmd_len && !c->end);
    if (c->writing) {
      assert(c->fault == BROKEN_PACKET && c->received == BLOCK / 2);
      c->writing = false;
    } else if (c->stream) {
      assert(c->stream == 25 && c->fault == STALLED_WRITE && c->busy);
    }
    c->stream = 0;
  }
  c->high_bytes = 0;
  c->selected = active;
}

static bool transfer(void *ctx, const uint8_t *tx, uint8_t *rx, size_t len) {
  card_t *c = ctx;
  if (c->fault == BUS_ERROR && c->selected) return false;
  for (size_t i = 0; i < len; ++i) {
    uint8_t byte = exchange(c, tx ? tx[i] : 0xff);
    if (rx) rx[i] = byte;
    if (c->fault == STATUS_IO && c->selected && c->commands[13] && !c->end) return false;
    if (c->fault == BROKEN_PACKET && c->writing && c->received == BLOCK / 2) return false;
  }
  return c->selected || c->fault != RELEASE_ERROR;
}

static void set_freq(void *ctx, uint32_t hz) {
  card_t *c = ctx;
  assert(!c->selected);
  if (hz != 400000) {
    released(c);
    assert(c->commands[9]);
  }
  c->hz = hz;
}

static uint32_t now_ms(void *ctx) {
  card_t *c = ctx;
  return c->ms++;
}

static panio_sd_spi_io_t callbacks(card_t *c) {
  return (panio_sd_spi_io_t){c, set_cs, set_freq, transfer, now_ms};
}

static void round_trip(panio_sd_spi_t *sd, uint32_t lba, uint32_t count) {
  card_t *c = sd->io.ctx;
  uint8_t input[8 * BLOCK], output[8 * BLOCK];
  size_t len = count * BLOCK;
  for (size_t i = 0; i < len; ++i) input[i] = (uint8_t)(lba + i * 17 + i / BLOCK);
  unsigned write_cmd = count == 1 ? 24 : 25;
  unsigned read_cmd = count == 1 ? 17 : 18;
  unsigned writes = c->commands[write_cmd], reads = c->commands[read_cmd];
  unsigned write_stops = c->stops, read_stops = c->commands[12];
  c->busy = 3;
  c->hz = 32000000;
  assert(panio_sd_spi_write_blocks(sd, lba, input, count) == PANIO_SD_OK);
  released(c);
  assert(c->ready && c->hz == sd->data_freq_hz);
  assert(c->commands[write_cmd] == writes + 1 && c->stops == write_stops + (count > 1));
  for (uint32_t i = 0; i < count; ++i)
    assert(memcmp(sector(c, lba + i), input + i * BLOCK, BLOCK) == 0);

  assert(panio_sd_spi_read_blocks(sd, lba, output, count) == PANIO_SD_OK);
  released(c);
  assert(c->ready && c->commands[read_cmd] == reads + 1);
  assert(c->commands[12] == read_stops + (count > 1));
  assert(memcmp(input, output, len) == 0);
}

static void exercise(panio_sd_card_type_t type, uint32_t requested, uint32_t expected) {
  card_t card = card_for(type);
  panio_sd_spi_io_t io = callbacks(&card);
  panio_sd_spi_t sd;
  assert(panio_sd_spi_init(&sd, &io, requested) == PANIO_SD_OK);
  released(&card);
  assert(sd.initialized && sd.card_type == type);
  assert(card.hz == expected && sd.data_freq_hz == expected);
  assert(card.polls == 3 && card.commands[55] == 3);
  assert(card.commands[8] == 1 && card.commands[58] == (type != PANIO_SD_CARD_SDSC_V1));
  assert(card.commands[16] == (type != PANIO_SD_CARD_SDHC));
  assert(card.commands[59] == 1 && card.crc_on);
  uint32_t sectors = type == PANIO_SD_CARD_SDHC ? HC_SECTORS : SC_SECTORS;
  assert(panio_sd_spi_sector_count(&sd) == sectors);
  round_trip(&sd, 0, 1);
  round_trip(&sd, 73, 2);
  round_trip(&sd, 0x12345, 4);
  round_trip(&sd, sectors - 8, 8);
  card.busy = 7;
  assert(panio_sd_spi_sync(&sd) == PANIO_SD_OK && card.ready);
  released(&card);
  panio_sd_spi_deinit(&sd);
  released(&card);
  assert(!sd.initialized && sd.card_type == PANIO_SD_CARD_NONE);
  assert(panio_sd_spi_sector_count(&sd) == 0 && panio_sd_spi_sync(&sd) == PANIO_SD_ERR_INVALID);
}

static void expect_init_error(card_t *c, panio_sd_err_t expected) {
  panio_sd_spi_io_t io = callbacks(c);
  panio_sd_spi_t sd;
  assert(panio_sd_spi_init(&sd, &io, 0) == expected);
  released(c);
  assert(!sd.initialized && panio_sd_spi_sector_count(&sd) == 0);
  assert(c->hz == 400000);
}

static void warm_reset(void) {
  card_t card = card_for(PANIO_SD_CARD_SDHC);
  panio_sd_spi_io_t io = callbacks(&card);
  panio_sd_spi_t sd;
  card.fault = RESET_CRC;
  assert(panio_sd_spi_init(&sd, &io, 0) == PANIO_SD_OK);
  assert(card.commands[0] == 2 && sd.initialized);
  released(&card);
}

static void init_errors(void) {
  card_t card = card_for(PANIO_SD_CARD_SDHC);
  card.fault = ABSENT;
  expect_init_error(&card, PANIO_SD_ERR_NO_CARD);
  assert(card.commands[0] > 1 && card.commands[0] <= 10);
  card.fault = BAD_ECHO;
  expect_init_error(&card, PANIO_SD_ERR_UNSUPPORTED);
  card.fault = BAD_VOLTAGE;
  expect_init_error(&card, PANIO_SD_ERR_UNSUPPORTED);
  card.fault = NEVER_READY;
  card.ms = UINT32_MAX - 100;
  expect_init_error(&card, PANIO_SD_ERR_TIMEOUT);
  assert(card.ms >= 899 && card.ms < 1000);

  card = card_for(PANIO_SD_CARD_SDSC_V1);
  card.fault = REJECT_APP;
  expect_init_error(&card, PANIO_SD_ERR_UNSUPPORTED);
  card = card_for(PANIO_SD_CARD_SDHC);
  card.fault = OCR_BUSY;
  expect_init_error(&card, PANIO_SD_ERR_UNSUPPORTED);
  assert(card.commands[58] == 1 && !card.commands[9]);
  card = card_for(PANIO_SD_CARD_SDHC);
  card.fault = REJECT_CRC;
  expect_init_error(&card, PANIO_SD_ERR_UNSUPPORTED);
  assert(card.commands[59] == 1 && !card.commands[9]);
  card = card_for(PANIO_SD_CARD_SDHC);
  card.fault = NO_TOKEN;
  expect_init_error(&card, PANIO_SD_ERR_TIMEOUT);
  card = card_for(PANIO_SD_CARD_SDHC);
  memset(card.csd + 7, 0xff, 3);
  expect_init_error(&card, PANIO_SD_ERR_UNSUPPORTED);
  card.csd[0] = 0x80;
  expect_init_error(&card, PANIO_SD_ERR_UNSUPPORTED);
  card = card_for(PANIO_SD_CARD_SDSC_V2);
  card.csd[5] = 0;
  expect_init_error(&card, PANIO_SD_ERR_UNSUPPORTED);
}

static void write_status(void) {
  card_t card = card_for(PANIO_SD_CARD_SDHC);
  panio_sd_spi_io_t io = callbacks(&card);
  panio_sd_spi_t sd;
  uint8_t buf[2 * BLOCK] = {1};
  assert(panio_sd_spi_init(&sd, &io, 0) == PANIO_SD_OK);
  card.status = 0x20;
  for (uint32_t count = 1; count <= 2; ++count) {
    assert(panio_sd_spi_write_blocks(&sd, 5, buf, count) == PANIO_SD_ERR_WRITE_REJECTED);
    assert(card.commands[13] == count && card.stops == count - 1);
    released(&card);
  }
  card.status = 0x0800;
  assert(panio_sd_spi_write_blocks(&sd, 5, buf, 1) == PANIO_SD_ERR_WRITE_REJECTED);
  released(&card);

  card = card_for(PANIO_SD_CARD_SDHC);
  assert(panio_sd_spi_init(&sd, &io, 0) == PANIO_SD_OK);
  card.fault = STATUS_IO;
  assert(panio_sd_spi_write_blocks(&sd, 5, buf, 1) == PANIO_SD_ERR_IO);
  released(&card);
}

static void rejected_writes(void) {
  card_t card = card_for(PANIO_SD_CARD_SDHC);
  panio_sd_spi_io_t io = callbacks(&card);
  panio_sd_spi_t sd;
  uint8_t buf[2 * BLOCK] = {1};
  assert(panio_sd_spi_init(&sd, &io, 0) == PANIO_SD_OK);
  card.fault = BAD_CRC;
  assert(panio_sd_spi_write_blocks(&sd, 5, buf, 1) == PANIO_SD_ERR_CRC);
  released(&card);
  assert(card.ready && !card.commands[12]);
  assert(panio_sd_spi_write_blocks(&sd, 5, buf, 2) == PANIO_SD_ERR_CRC);
  released(&card);
  assert(card.ready && card.commands[12] == 1);
  card.fault = REJECT_WRITE;
  assert(panio_sd_spi_write_blocks(&sd, 5, buf, 2) == PANIO_SD_ERR_WRITE_REJECTED);
  released(&card);
  assert(card.ready && card.commands[12] == 2);
  assert(!card.stops && !card.commands[13] && !card.used);
}

static void io_errors(void) {
  card_t card = card_for(PANIO_SD_CARD_SDHC);
  panio_sd_spi_io_t io = callbacks(&card);
  panio_sd_spi_t sd;
  uint8_t buf[2 * BLOCK] = {1};
  assert(panio_sd_spi_init(&sd, &io, 0) == PANIO_SD_OK);
  card.fault = NO_TOKEN;
  card.ms = UINT32_MAX - 30;
  assert(panio_sd_spi_read_blocks(&sd, 5, buf, 2) == PANIO_SD_ERR_TIMEOUT);
  released(&card);
  assert(card.ms < 1000 && card.commands[12] == 1 && card.ready);
  card.fault = BUS_ERROR;
  assert(panio_sd_spi_read_blocks(&sd, 5, buf, 1) == PANIO_SD_ERR_IO);
  released(&card);
  card.fault = RELEASE_ERROR;
  assert(panio_sd_spi_sync(&sd) == PANIO_SD_ERR_IO);
  released(&card);
  card.fault = NORMAL;
  card.ms = UINT32_MAX - 10;
  card.busy = 1000;
  assert(panio_sd_spi_sync(&sd) == PANIO_SD_ERR_TIMEOUT);
  released(&card);
  assert(card.ms >= 489 && card.ms < 500);
  card.busy = 0;
  round_trip(&sd, 5, 2);
}

static void flipped_bits(void) {
  card_t card;
  for (unsigned bit = 0; bit < (sizeof card.csd + 2) * 8; ++bit) {
    card = card_for(PANIO_SD_CARD_SDHC);
    card.fault = FLIPPED_BIT;
    card.flip = bit;
    expect_init_error(&card, PANIO_SD_ERR_CRC);
  }
  card = card_for(PANIO_SD_CARD_SDHC);
  panio_sd_spi_io_t io = callbacks(&card);
  panio_sd_spi_t sd;
  uint8_t buf[2 * BLOCK];
  assert(panio_sd_spi_init(&sd, &io, 0) == PANIO_SD_OK);
  card.fault = FLIPPED_BIT;
  for (card.flip = 0; card.flip < (BLOCK + 2) * 8; ++card.flip) {
    assert(panio_sd_spi_read_blocks(&sd, 5, buf, 1 + card.flip % 2) == PANIO_SD_ERR_CRC);
    released(&card);
  }
  assert(panio_sd_spi_present(&sd));
  released(&card);
  card.fault = NORMAL;
  round_trip(&sd, 5, 2);
}

/* Returns whether the read ended before the card was pulled. */
static bool read_while_pulled(unsigned pull_in, uint32_t count) {
  card_t card = card_for(PANIO_SD_CARD_SDHC);
  panio_sd_spi_io_t io = callbacks(&card);
  panio_sd_spi_t sd;
  uint8_t buf[2 * BLOCK];
  assert(panio_sd_spi_init(&sd, &io, 0) == PANIO_SD_OK);
  round_trip(&sd, 5, count);
  assert(panio_sd_spi_present(&sd));
  card.pull_in = pull_in;
  panio_sd_err_t err = panio_sd_spi_read_blocks(&sd, 5, buf, count);
  released(&card);
  for (uint32_t i = 0; i < count && !err; ++i)
    assert(memcmp(sector(&card, 5 + i), buf + i * BLOCK, BLOCK) == 0);
  if (card.fault != PULLED) return true;
  assert(!panio_sd_spi_present(&sd));
  released(&card);
  return false;
}

static void pulled_reads(void) {
  for (uint32_t count = 1; count <= 2; ++count) {
    unsigned pull_in = 1;
    while (!read_while_pulled(pull_in, count)) ++pull_in;
    assert(pull_in > count * BLOCK);
  }
}

static void presence(void) {
  card_t card = card_for(PANIO_SD_CARD_SDHC);
  panio_sd_spi_io_t io = callbacks(&card);
  panio_sd_spi_t sd = {0};
  assert(!panio_sd_spi_present(NULL) && !panio_sd_spi_present(&sd));
  assert(panio_sd_spi_init(&sd, &io, 0) == PANIO_SD_OK);
  card.status = 0x0820;
  assert(panio_sd_spi_present(&sd));
  released(&card);
  card.busy = 2000;
  assert(panio_sd_spi_present(&sd));
  released(&card);
}

static void interrupted_writes(void) {
  card_t card = card_for(PANIO_SD_CARD_SDHC);
  panio_sd_spi_io_t io = callbacks(&card);
  panio_sd_spi_t sd;
  uint8_t buf[2 * BLOCK] = {1};
  assert(panio_sd_spi_init(&sd, &io, 0) == PANIO_SD_OK);
  card.fault = BROKEN_PACKET;
  assert(panio_sd_spi_write_blocks(&sd, 5, buf, 2) == PANIO_SD_ERR_IO);
  released(&card);
  assert(!card.used);
  card.fault = STALLED_WRITE;
  assert(panio_sd_spi_write_blocks(&sd, 5, buf, 2) == PANIO_SD_ERR_TIMEOUT);
  released(&card);
  assert(card.used == 1 && card.busy);
}

static void invalid_range(panio_sd_spi_t *sd, uint32_t lba, uint32_t count) {
  uint8_t buf[BLOCK];
  assert(panio_sd_spi_read_blocks(sd, lba, buf, count) == PANIO_SD_ERR_INVALID);
  assert(panio_sd_spi_write_blocks(sd, lba, buf, count) == PANIO_SD_ERR_INVALID);
}

static void invalid_arguments(void) {
  card_t card = card_for(PANIO_SD_CARD_SDSC_V1);
  panio_sd_spi_io_t io = callbacks(&card);
  panio_sd_spi_t sd = {0};
  invalid_range(NULL, 0, 1);
  invalid_range(&sd, 0, 1);
  assert(panio_sd_spi_init(NULL, &io, 0) == PANIO_SD_ERR_INVALID);
  assert(panio_sd_spi_init(&sd, NULL, 0) == PANIO_SD_ERR_INVALID);
  io.transfer = NULL;
  assert(panio_sd_spi_init(&sd, &io, 0) == PANIO_SD_ERR_INVALID);
  io = callbacks(&card);
  io.set_cs = NULL;
  assert(panio_sd_spi_init(&sd, &io, 0) == PANIO_SD_ERR_INVALID);
  io = callbacks(&card);
  io.now_ms = NULL;
  assert(panio_sd_spi_init(&sd, &io, 0) == PANIO_SD_ERR_INVALID);
  io = callbacks(&card);
  io.set_freq_hz = NULL;
  card.hz = 400000;
  assert(panio_sd_spi_init(&sd, &io, 0) == PANIO_SD_OK);
  assert(panio_sd_spi_read_blocks(&sd, 0, NULL, 1) == PANIO_SD_ERR_INVALID);
  assert(panio_sd_spi_write_blocks(&sd, 0, NULL, 1) == PANIO_SD_ERR_INVALID);
  invalid_range(&sd, 0, 0);
  invalid_range(&sd, SC_SECTORS, 1);
  invalid_range(&sd, SC_SECTORS - 1, 2);
  invalid_range(&sd, UINT32_MAX, 2);
  invalid_range(&sd, 2, UINT32_MAX);
  sd.sector_count = UINT32_MAX;
  invalid_range(&sd, UINT32_MAX / BLOCK + 1, 1);
  invalid_range(&sd, UINT32_MAX / BLOCK, 2);
  released(&card);
}

int main(void) {
  assert(panio_sd_crc16_ccitt((const uint8_t *)"123456789", 9) == 0x31c3);
  exercise(PANIO_SD_CARD_SDHC, 0, 12000000);
  exercise(PANIO_SD_CARD_SDSC_V1, 8000000, 8000000);
  exercise(PANIO_SD_CARD_SDSC_V2, UINT32_MAX, 25000000);
  warm_reset();
  init_errors();
  rejected_writes();
  write_status();
  io_errors();
  flipped_bits();
  pulled_reads();
  presence();
  interrupted_writes();
  invalid_arguments();
  puts("PASS sd_spi");
  return 0;
}
