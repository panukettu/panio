/* One copy per element type, whose name replaces the T. An array that is not on the heap has no
 * reference count, so any pointer can go through these. PANIO_RELEASE_T gives back what an element
 * holds; lines with it are left out where elements hold nothing. */

/* @snippet panio_arr_discard_T */
static void panio_arr_discard_T(const panio_array_T_t *array, uint16_t at, uint16_t count) {
  for (uint16_t i = 0; i < count; i++) PANIO_RELEASE_T(array->data[at + i]);
}

/* @snippet panio_arr_release_T */
static void panio_arr_release_T(panio_array_T_t *array) {
  if (array != NULL && (array->flags & PANIO_ARR_HEAP) != 0 && panio_heap_dec(array)) {
    for (uint16_t i = 0; i < array->length; i++) PANIO_RELEASE_T(array->data[i]);
    panio_heap_free(array->data);
    panio_heap_free(array);
  }
}

/* @snippet panio_arr_move_T */
/* Stores a reference that the caller gives up. */
static void panio_arr_move_T(panio_array_T_t **slot, panio_array_T_t *next) {
  panio_array_T_t *old = *slot;
  *slot = next;
  panio_arr_release_T(old);
}

/* @snippet panio_arr_drop_T */
static void panio_arr_drop_T(panio_array_T_t **slot) { panio_arr_move_T(slot, NULL); }

/* @snippet panio_arr_retain_T */
static panio_array_T_t *panio_arr_retain_T(panio_array_T_t *array, const char *file,
                                           uint16_t line) {
  if (array != NULL && (array->flags & PANIO_ARR_HEAP) != 0) panio_heap_retain(array, file, line);
  return array;
}

/* @snippet panio_arr_put_T */
static void panio_arr_put_T(panio_array_T_t **slot, panio_array_T_t *next, const char *file,
                            uint16_t line) {
  panio_arr_move_T(slot, panio_arr_retain_T(next, file, line));
}

/* @snippet panio_arr_renew_T */
/* Puts a new array without elements in the slot. */
static void panio_arr_renew_T(panio_array_T_t **slot, const char *file, uint16_t line) {
  panio_arr_drop_T(slot);
  panio_array_T_t *made = panio_heap_alloc(sizeof *made, file, line);
  *made = (panio_array_T_t){NULL, 0, 0, PANIO_ARR_HEAP, PANIO_ARR_UNWATCHED};
  *slot = made;
}

/* @snippet panio_arr_try_renew_T */
/* Like renew, but leaves the slot empty if the heap has no room. */
static bool panio_arr_try_renew_T(panio_array_T_t **slot) {
  panio_arr_drop_T(slot);
  panio_array_T_t *made = panio_heap_try_alloc(sizeof *made);
  if (made == NULL) return false;
  *made = (panio_array_T_t){NULL, 0, 0, PANIO_ARR_HEAP, PANIO_ARR_UNWATCHED};
  *slot = made;
  return true;
}

/* @snippet panio_arr_extend_T */
/* Makes room for count elements at the end and returns the index of the first one. */
static uint16_t panio_arr_extend_T(panio_array_T_t *array, uint16_t count, const char *file,
                                   uint16_t line) {
  uint16_t at = array->length;
  if (count > array->capacity - at) {
    if ((array->flags & PANIO_ARR_HEAP) == 0) panio_fault(file, line);
    uint16_t needed = count > UINT16_MAX - at ? UINT16_MAX : (uint16_t)(at + count);
    array->data = panio_heap_grow_array(array->data, &array->capacity, needed, sizeof *array->data,
                                        file, line);
  }
  array->length = (uint16_t)(at + count);
  return at;
}

/* @snippet panio_arr_try_extend_T */
/* Adds one element of zeros to an array on the heap, if that has room for it. */
static bool panio_arr_try_extend_T(panio_array_T_t *array) {
  uint16_t at = array->length;
  if (at == array->capacity) {
    void *data = panio_heap_try_grow_array(array->data, &array->capacity, (uint16_t)(at + 1u),
                                           sizeof *array->data);
    if (data == NULL) return false;
    array->data = data;
  }
  memset(&array->data[at], 0, sizeof *array->data);
  array->length = (uint16_t)(at + 1u);
  return true;
}

/* @snippet panio_arr_gap_T */
/* Moves the elements behind those that are removed, so that others fit in their place. */
static void panio_arr_gap_T(panio_array_T_t *array, uint16_t at, uint16_t removed, uint32_t added,
                            const char *file, uint16_t line) {
  uint16_t kept = (uint16_t)(array->length - removed);
  uint16_t tail = (uint16_t)(kept - at);
  if (added > removed) {
    uint32_t more = added - removed;
    (void)panio_arr_extend_T(array, more > UINT16_MAX ? UINT16_MAX : (uint16_t)more, file, line);
  }
  if (tail > 0) {
    memmove(&array->data[at + added], &array->data[at + removed], tail * sizeof *array->data);
  }
  array->length = (uint16_t)(kept + added);
}

/* @snippet panio_arr_replace_T */
/* Stores another array in a watched state field; only that one tells the watchers of changes. */
static void panio_arr_replace_T(panio_array_T_t **field, panio_array_T_t *next, uint8_t watch,
                                const char *file, uint16_t line) {
  if (*field == next) return;
  (void)panio_arr_retain_T(next, file, line);
  (*field)->watch = PANIO_ARR_UNWATCHED;
  next->watch = watch;
  panio_arr_move_T(field, next);
  panio_rt_mark_dirty(panio_app_rt0(), watch);
}
