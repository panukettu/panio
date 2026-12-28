#ifndef PANIO_BTSTACK_CONFIG_H
#define PANIO_BTSTACK_CONFIG_H

/* A GATT server for one central. Nothing is persisted: bonds would need flash writes. */

#define ENABLE_LE_PERIPHERAL
#define ENABLE_SOFTWARE_AES128
#define HAVE_EMBEDDED_TIME_MS

#define MAX_NR_HCI_CONNECTIONS 1
#define MAX_NR_LE_DEVICE_DB_ENTRIES 1
#define MAX_NR_SM_LOOKUP_ENTRIES 1
#define MAX_NR_WHITELIST_ENTRIES 1

/* 16 characteristics, each in its own service with 128-bit UUIDs, take 1328 bytes. */
#define MAX_ATT_DB_SIZE 1536

/* The CYW43 transport puts 4 bytes in front of a packet and moves whole words. */
#define HCI_OUTGOING_PRE_BUFFER_SIZE 4
#define HCI_ACL_CHUNK_SIZE_ALIGNMENT 4
#define HCI_ACL_PAYLOAD_SIZE (255 + 4)
#define HCI_RESET_RESEND_TIMEOUT_MS 1000

/* Flow control, because the bus shared with Wi-Fi overruns when the chip sends freely. */
#define ENABLE_HCI_CONTROLLER_TO_HOST_FLOW_CONTROL
#define HCI_HOST_ACL_PACKET_LEN HCI_ACL_PAYLOAD_SIZE
#define HCI_HOST_ACL_PACKET_NUM 3
#define HCI_HOST_SCO_PACKET_LEN 0
#define HCI_HOST_SCO_PACKET_NUM 0
#define MAX_NR_CONTROLLER_ACL_BUFFERS 3
#define MAX_NR_CONTROLLER_SCO_PACKETS 0

#if defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL
#ifndef ENABLE_LE_CENTRAL
#define ENABLE_LE_CENTRAL
#endif
#ifndef MAX_NR_GATT_CLIENTS
#define MAX_NR_GATT_CLIENTS 1
#endif
/* gatt_client.c writes its event headers in front of a received value. */
#define HCI_INCOMING_PRE_BUFFER_SIZE 6
#endif

#endif
