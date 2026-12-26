/* One copy per type of value that holds references, whose name replaces the V. */

/* @snippet panio_val_move_V */
static void panio_val_move_V(panio_V_t *place, panio_V_t next) {
  panio_V_t old = *place;
  *place = next;
  panio_val_release_V(old);
}

/* @snippet panio_val_drop_V */
static void panio_val_drop_V(panio_V_t *place) { panio_val_move_V(place, (panio_V_t){0}); }

/* @snippet panio_val_put_V */
static void panio_val_put_V(panio_V_t *place, panio_V_t next, const char *file, uint16_t line) {
  panio_val_move_V(place, panio_val_retain_V(next, file, line));
}
