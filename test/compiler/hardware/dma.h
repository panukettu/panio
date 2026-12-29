#define NUM_DMA_CHANNELS 2
#define SRAM_BASE (XIP_BASE + sizeof flash)
typedef struct { uintptr_t read_addr; bool busy; } dma_channel_hw_t;
extern dma_channel_hw_t channels[NUM_DMA_CHANNELS];
static inline bool dma_channel_is_busy(unsigned i) { return channels[i].busy; }
static inline dma_channel_hw_t *dma_channel_hw_addr(unsigned i) { return &channels[i]; }
