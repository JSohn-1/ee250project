/* Based on Lab 4 */
#include "led.h"

#include <string.h>

#include "driver/rmt_tx.h"
#include "driver/rmt_encoder.h"
#include "esp_log.h"

static const char *TAG = "led";

#define LED_RMT_RESOLUTION_HZ 10000000

#define WS2812_T0H_TICKS 4
#define WS2812_T0L_TICKS 8
#define WS2812_T1H_TICKS 8
#define WS2812_T1L_TICKS 4
#define WS2812_RESET_TICKS 800

#define WS2812_BITS 24
#define WS2812_FRAME_SYMBOLS (WS2812_BITS + 1)

static rmt_channel_handle_t s_chan;
static rmt_encoder_handle_t s_encoder;
static rmt_symbol_word_t    s_frame[WS2812_FRAME_SYMBOLS];

static void ws2812_build_frame(uint8_t g, uint8_t r, uint8_t b)
{
    const uint8_t grb[3] = { g, r, b };

    int i = 0;
    for (int byte = 0; byte < 3; byte++) {
        for (int bit = 7; bit >= 0; bit--) {
            bool one = (grb[byte] >> bit) & 1;
            s_frame[i].level0    = 1;
            s_frame[i].duration0 = one ? WS2812_T1H_TICKS : WS2812_T0H_TICKS;
            s_frame[i].level1    = 0;
            s_frame[i].duration1 = one ? WS2812_T1L_TICKS : WS2812_T0L_TICKS;
            i++;
        }
    }

    s_frame[i].level0    = 0;
    s_frame[i].duration0 = WS2812_RESET_TICKS / 2;
    s_frame[i].level1    = 0;
    s_frame[i].duration1 = WS2812_RESET_TICKS / 2;
}

static esp_err_t ws2812_send(uint8_t g, uint8_t r, uint8_t b)
{
    ws2812_build_frame(g, r, b);

    rmt_transmit_config_t tx_cfg = {
        .loop_count = 0,
    };

    esp_err_t err = rmt_transmit(s_chan, s_encoder, s_frame,
                                 sizeof(s_frame), &tx_cfg);
    if (err != ESP_OK) {
        return err;
    }

    return rmt_tx_wait_all_done(s_chan, 100);
}

esp_err_t led_init(void)
{
    rmt_tx_channel_config_t chan_cfg = {
        .gpio_num          = LED_GPIO,
        .clk_src           = RMT_CLK_SRC_DEFAULT,
        .resolution_hz     = LED_RMT_RESOLUTION_HZ,
        .mem_block_symbols = 64,
        .trans_queue_depth = 4,
    };
    esp_err_t err = rmt_new_tx_channel(&chan_cfg, &s_chan);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "rmt_new_tx_channel failed: %s", esp_err_to_name(err));
        return err;
    }

    rmt_copy_encoder_config_t enc_cfg = {};
    err = rmt_new_copy_encoder(&enc_cfg, &s_encoder);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "rmt_new_copy_encoder failed: %s", esp_err_to_name(err));
        return err;
    }

    err = rmt_enable(s_chan);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "rmt_enable failed: %s", esp_err_to_name(err));
        return err;
    }

    ESP_LOGI(TAG, "WS2812 ready on GPIO %d (set LED_GPIO to 48 for a "
                  "DevKitC-1 v1.0 board)", LED_GPIO);

    return ws2812_send(0, 0, 0);
}

esp_err_t led_set_rgb(uint8_t r, uint8_t g, uint8_t b)
{
    return ws2812_send(g, r, b);
}
