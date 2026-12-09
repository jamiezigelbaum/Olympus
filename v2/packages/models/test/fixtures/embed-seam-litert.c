/* A LiteRT test library that records calls and reads the reply dimension from fake weights. */
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>

static FILE *receipt;
static size_t dimension;
static float *vector;
static int log_level;

void litert_lm_set_min_log_level(int level) {
    log_level = level;
}

void *litert_lm_embedding_engine_settings_create(const char *model, const char *device,
                                                const char *vision, const char *audio) {
    receipt = fopen(model, "a+b");
    if (!receipt) return NULL;
    rewind(receipt);
    if (fscanf(receipt, "dimension %zu", &dimension) != 1 || dimension == 0) return NULL;
    vector = calloc(dimension, sizeof(*vector));
    if (!vector) return NULL;
    vector[0] = 1;
    fseek(receipt, 0, SEEK_END);
    fprintf(receipt, "min_log_level %d\n", log_level);
    fprintf(receipt, "device %s %d\n", device, vision != NULL);
    return receipt;
}

void litert_lm_embedding_engine_settings_delete(void *settings) {}
void litert_lm_embedding_engine_settings_set_cache_dir(void *settings, const char *dir) {}
void litert_lm_embedding_engine_settings_set_num_threads(void *settings, int count) {
    fprintf(receipt, "num_threads %d\n", count);
}

void litert_lm_embedding_engine_settings_set_min_input_length(void *settings, int length) {
    fprintf(receipt, "min_input_length %d\n", length);
}

void litert_lm_embedding_engine_settings_set_activation_data_type(void *settings, int type) {
    fprintf(receipt, "activation_data_type %d\n", type);
}

void litert_lm_embedding_engine_settings_set_max_input_length(void *settings, int length) {
    fprintf(receipt, "max_input_length %d\n", length);
    fflush(receipt);
}

void litert_lm_embedding_engine_settings_set_vision_tokens_per_image(void *settings, int count) {
    fprintf(receipt, "vision_tokens_per_image %d\n", count);
    fflush(receipt);
}

void *litert_lm_embedding_engine_create(void *settings) {
    return settings;
}

void litert_lm_embedding_engine_delete(void *engine) {
    fclose(receipt);
    free(vector);
}

void *litert_lm_embedding_options_create(void) {
    return vector;
}

void litert_lm_embedding_options_delete(void *options) {}
void litert_lm_embedding_options_set_normalize(void *options, bool normalize) {
    fprintf(receipt, "normalize %d\n", normalize);
}

void litert_lm_embedding_options_set_input_overflow_strategy(void *options, int mode) {
    fprintf(receipt, "overflow_strategy %d\n", mode);
    fflush(receipt);
}

void *litert_lm_input_data_create(int kind, const unsigned char *data, size_t length) {
    fprintf(receipt, "input %d ", kind);
    for (size_t i = 0; i < length; i++) {
        fprintf(receipt, "%02x", (unsigned int)data[i]);
    }
    fputc('\n', receipt);
    fflush(receipt);
    return vector;
}

void litert_lm_input_data_delete(void *input) {}

void *litert_lm_embedding_engine_compute_embedding_batch(void *engine, void *inputs,
                                                       void *sizes, size_t count, void *options) {
    fputs("compute\n", receipt);
    fflush(receipt);
    return vector;
}

size_t litert_lm_embedding_responses_get_size(void *responses) {
    return 1;
}

void *litert_lm_embedding_responses_get_at(void *responses, size_t index) {
    return responses;
}

size_t litert_lm_embedding_response_get_size(void *response) {
    fprintf(receipt, "reply_dimension %zu\n", dimension);
    fflush(receipt);
    return dimension;
}

float *litert_lm_embedding_response_get_values(void *response) {
    return vector;
}

void litert_lm_embedding_responses_delete(void *responses) {}
