/*
 * cafe-mcp-bridge.c
 *
 * Lightweight single-threaded POSIX loopback stdio-to-HTTP relay for Cafe Code
 * MCP endpoints (/mcp, /mcp/scheduling, /mcp/visualizations).
 *
 * Preserves every security and protocol invariant of apps/server/src/mcp/localBridge.ts
 * and privateFiles.ts without spawning an Electron/Node runtime (~1-2 MB RSS,
 * 1 OS thread, ~1 ms startup):
 *   - Strictly validates private connection.json on EVERY request (lstat +
 *     O_NOFOLLOW + fstat same dev/ino + regular file + nlink == 1 + euid +
 *     mode & 077 == 0 + <= 16 KiB + exact size read + strict UTF-8).
 *   - Loopback-only target: http://127.0.0.1:<port><exact-path> (no TLS, DNS,
 *     userinfo, query, hash, or redirects). Enforces exact audience for
 *     scheduling and visualization bridges.
 *   - Line-delimited JSON-RPC 2.0 on stdin/stdout with 16 MiB message ceiling,
 *     max 4 concurrent in-flight requests, duplicate in-flight ID refusal,
 *     notifications/cancelled socket abort, stdin EOF abort of all in-flight
 *     requests, zero mutation retries, and fixed sanitized error responses.
 */

#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <math.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#ifdef POLLRDHUP
#define STDIN_HUP_EVENTS POLLRDHUP
#define STDIN_EOF_REVENTS (POLLHUP | POLLRDHUP)
#elif defined(__APPLE__)
/* XNU registers a read filter only if a read event or POLLHUP is requested. */
#define STDIN_HUP_EVENTS POLLHUP
#define STDIN_EOF_REVENTS POLLHUP
#else
#define STDIN_HUP_EVENTS 0
#define STDIN_EOF_REVENTS POLLHUP
#endif

#define MAX_MESSAGE_BYTES (16u * 1024u * 1024u)
#define MAX_CONNECTION_BYTES (16u * 1024u)
#define MAX_HEADER_BYTES (64u * 1024u)
#define MAX_IN_FLIGHT 4
#define INITIAL_LINE_CAPACITY 8192u
#define MAX_JSON_DEPTH 256
#define MAX_STDOUT_BACKPRESSURE (16u * 1024u * 1024u)
#define MAX_STDOUT_QUEUE_BYTES (32u * 1024u * 1024u + 1024u * 1024u)
#define SLOT_CONNECT_TIMEOUT_MS 10000
#define SLOT_IDLE_TIMEOUT_MS 300000

typedef enum {
  TARGET_CAFE_CODE = 0,
  TARGET_SCHEDULING = 1,
  TARGET_VISUALIZATIONS = 2,
} BridgeTarget;

typedef enum {
  ID_NONE = 0,
  ID_STRING = 1,
  ID_NUMBER = 2,
} IdKind;

typedef struct {
  IdKind kind;
  char *str;
  size_t str_len;
  double num;
  char *raw_json;
  size_t raw_len;
} RpcId;

typedef enum {
  SLOT_FREE = 0,
  SLOT_CONNECTING = 1,
  SLOT_WRITING = 2,
  SLOT_READING = 3,
} SlotState;

typedef enum {
  BODY_NONE = 0,
  BODY_CONTENT_LENGTH = 1,
  BODY_CHUNKED = 2,
  BODY_EOF = 3,
} BodyMode;

typedef enum {
  CHUNK_SIZE_LINE = 0,
  CHUNK_DATA = 1,
  CHUNK_DATA_CR = 2,
  CHUNK_DATA_LF = 3,
  CHUNK_TRAILERS = 4,
  CHUNK_DONE = 5,
} ChunkState;

typedef struct {
  SlotState state;
  int fd;
  RpcId id;
  bool is_tools_call;
  bool is_initialize;
  bool request_started;

  /* Outgoing HTTP request buffer (scrubbed and freed once sent). */
  char *req_buf;
  size_t req_len;
  size_t req_sent;

  /* Incoming HTTP response header and body accumulation. */
  bool headers_done;
  char *hdr_buf;
  size_t hdr_len;
  size_t hdr_cap;
  int status_code;
  BodyMode body_mode;
  size_t content_length;

  char *body_buf;
  size_t body_len;
  size_t body_cap;

  /* Incremental RFC 9112 chunked decoder state. */
  ChunkState chunk_state;
  size_t chunk_rem;
  char chunk_line[128];
  size_t chunk_line_len;
  bool chunk_in_ext;
  bool chunk_seen_cr;
  size_t chunk_meta_bytes;
  int trailer_crlf_state;
  int64_t last_activity_ms;
} RequestSlot;

typedef struct {
  char *data;
  size_t len;
  size_t sent;
  size_t cap;
  bool failed;
} WriteQueue;

static int64_t monotonic_ms(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
  return (int64_t)ts.tv_sec * 1000 + (int64_t)(ts.tv_nsec / 1000000L);
}

static int64_t slot_timeout_ms(const RequestSlot *slot) {
  return (slot->state == SLOT_CONNECTING) ? SLOT_CONNECT_TIMEOUT_MS : SLOT_IDLE_TIMEOUT_MS;
}

static void secure_zero(void *ptr, size_t len) {
  if (!ptr || len == 0) return;
  volatile unsigned char *p = (volatile unsigned char *)ptr;
  while (len--) *p++ = 0;
}

static void write_stderr_fixed(const char *msg) {
  size_t len = strlen(msg);
  size_t off = 0;
  while (off < len) {
    ssize_t n = write(STDERR_FILENO, msg + off, len - off);
    if (n < 0) {
      if (errno == EINTR) continue;
      break;
    }
    off += (size_t)n;
  }
}

static bool set_nonblocking_cloexec(int fd) {
  int flags = fcntl(fd, F_GETFD);
  if (flags < 0 || fcntl(fd, F_SETFD, flags | FD_CLOEXEC) < 0) return false;
  int fl = fcntl(fd, F_GETFL);
  if (fl < 0 || fcntl(fd, F_SETFL, fl | O_NONBLOCK) < 0) return false;
  return true;
}

static void rpc_id_free(RpcId *id) {
  free(id->str);
  free(id->raw_json);
  memset(id, 0, sizeof(*id));
}

static bool rpc_id_equal(const RpcId *a, const RpcId *b) {
  if (a->kind != b->kind) return false;
  if (a->kind == ID_STRING) {
    return a->str_len == b->str_len &&
           (a->str_len == 0 || memcmp(a->str, b->str, a->str_len) == 0);
  }
  if (a->kind == ID_NUMBER) {
    return a->num == b->num;
  }
  return false;
}

/* Strict RFC 3629 UTF-8 validator (rejects overlongs, surrogates, > U+10FFFF). */
static bool is_valid_utf8(const unsigned char *s, size_t len) {
  size_t i = 0;
  while (i < len) {
    unsigned char b0 = s[i];
    if (b0 <= 0x7Fu) {
      i += 1;
    } else if (b0 >= 0xC2u && b0 <= 0xDFu) {
      if (i + 1 >= len) return false;
      unsigned char b1 = s[i + 1];
      if ((b1 & 0xC0u) != 0x80u) return false;
      i += 2;
    } else if (b0 == 0xE0u) {
      if (i + 2 >= len) return false;
      unsigned char b1 = s[i + 1], b2 = s[i + 2];
      if (b1 < 0xA0u || b1 > 0xBFu || (b2 & 0xC0u) != 0x80u) return false;
      i += 3;
    } else if ((b0 >= 0xE1u && b0 <= 0xECu) || (b0 >= 0xEEu && b0 <= 0xEFu)) {
      if (i + 2 >= len) return false;
      unsigned char b1 = s[i + 1], b2 = s[i + 2];
      if ((b1 & 0xC0u) != 0x80u || (b2 & 0xC0u) != 0x80u) return false;
      i += 3;
    } else if (b0 == 0xEDu) {
      if (i + 2 >= len) return false;
      unsigned char b1 = s[i + 1], b2 = s[i + 2];
      if (b1 < 0x80u || b1 > 0x9Fu || (b2 & 0xC0u) != 0x80u) return false;
      i += 3;
    } else if (b0 == 0xF0u) {
      if (i + 3 >= len) return false;
      unsigned char b1 = s[i + 1], b2 = s[i + 2], b3 = s[i + 3];
      if (b1 < 0x90u || b1 > 0xBFu || (b2 & 0xC0u) != 0x80u || (b3 & 0xC0u) != 0x80u)
        return false;
      i += 4;
    } else if (b0 >= 0xF1u && b0 <= 0xF3u) {
      if (i + 3 >= len) return false;
      unsigned char b1 = s[i + 1], b2 = s[i + 2], b3 = s[i + 3];
      if ((b1 & 0xC0u) != 0x80u || (b2 & 0xC0u) != 0x80u || (b3 & 0xC0u) != 0x80u) return false;
      i += 4;
    } else if (b0 == 0xF4u) {
      if (i + 3 >= len) return false;
      unsigned char b1 = s[i + 1], b2 = s[i + 2], b3 = s[i + 3];
      if (b1 < 0x80u || b1 > 0x8Fu || (b2 & 0xC0u) != 0x80u || (b3 & 0xC0u) != 0x80u)
        return false;
      i += 4;
    } else {
      return false;
    }
  }
  return true;
}

/* ============================================================================
 * Minimal RFC 8259 JSON validator & selective string/number/object extractor
 * ============================================================================ */

typedef struct {
  const char *src;
  size_t len;
  size_t pos;
  int depth;
} JsonParser;

static void jp_skip_ws(JsonParser *p) {
  while (p->pos < p->len) {
    char c = p->src[p->pos];
    if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
      p->pos++;
    } else {
      break;
    }
  }
}

static int hex_val(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

static bool jp_parse_hex4(JsonParser *p, uint32_t *out) {
  if (p->pos + 4 > p->len) return false;
  uint32_t v = 0;
  for (int i = 0; i < 4; i++) {
    int d = hex_val(p->src[p->pos + (size_t)i]);
    if (d < 0) return false;
    v = (v << 4) | (uint32_t)d;
  }
  p->pos += 4;
  *out = v;
  return true;
}

static bool buf_append(char **buf, size_t *len, size_t *cap, const char *data, size_t n,
                       size_t max_bytes) {
  if (n > max_bytes || *len > max_bytes - n) return false;
  size_t need = *len + n + 1;
  if (need > *cap) {
    size_t next = *cap ? *cap : 64;
    while (next < need) {
      if (next > (max_bytes + 1) / 2) {
        next = max_bytes + 1;
        break;
      }
      next *= 2;
    }
    if (next < need) next = need;
    char *grown = realloc(*buf, next);
    if (!grown) return false;
    *buf = grown;
    *cap = next;
  }
  if (n > 0) memcpy(*buf + *len, data, n);
  *len += n;
  (*buf)[*len] = '\0';
  return true;
}

static bool encode_utf8_cp(uint32_t cp, char out[4], size_t *out_len) {
  if (cp <= 0x7Fu) {
    out[0] = (char)cp;
    *out_len = 1;
    return true;
  }
  if (cp <= 0x7FFu) {
    out[0] = (char)(0xC0u | (cp >> 6));
    out[1] = (char)(0x80u | (cp & 0x3Fu));
    *out_len = 2;
    return true;
  }
  if (cp <= 0xFFFFu) {
    if (cp >= 0xD800u && cp <= 0xDFFFu) return false;
    out[0] = (char)(0xE0u | (cp >> 12));
    out[1] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
    out[2] = (char)(0x80u | (cp & 0x3Fu));
    *out_len = 3;
    return true;
  }
  if (cp <= 0x10FFFFu) {
    out[0] = (char)(0xF0u | (cp >> 18));
    out[1] = (char)(0x80u | ((cp >> 12) & 0x3Fu));
    out[2] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
    out[3] = (char)(0x80u | (cp & 0x3Fu));
    *out_len = 4;
    return true;
  }
  return false;
}

/*
 * Parse a JSON string starting at '"'.
 * If out_str != NULL, writes decoded UTF-8 bytes (heap-allocated, NUL-terminated)
 * up to max_out bytes. Also optionally captures the raw JSON token slice.
 */
static bool jp_parse_string(JsonParser *p, char **out_str, size_t *out_len, size_t max_out,
                            size_t *raw_start, size_t *raw_len) {
  if (p->pos >= p->len || p->src[p->pos] != '"') return false;
  size_t start = p->pos;
  p->pos++;

  char *buf = NULL;
  size_t len = 0;
  size_t cap = 0;

  while (p->pos < p->len) {
    unsigned char c = (unsigned char)p->src[p->pos];
    if (c == '"') {
      p->pos++;
      if (raw_start) *raw_start = start;
      if (raw_len) *raw_len = p->pos - start;
      if (out_str) {
        if (!buf) {
          buf = malloc(1);
          if (!buf) return false;
          buf[0] = '\0';
        }
        *out_str = buf;
        if (out_len) *out_len = len;
      }
      return true;
    }
    if (c < 0x20u) {
      free(buf);
      return false;
    }
    if (c == '\\') {
      p->pos++;
      if (p->pos >= p->len) {
        free(buf);
        return false;
      }
      char esc = p->src[p->pos++];
      char ch = 0;
      if (esc == '"' || esc == '\\' || esc == '/') {
        ch = esc;
      } else if (esc == 'b') {
        ch = '\b';
      } else if (esc == 'f') {
        ch = '\f';
      } else if (esc == 'n') {
        ch = '\n';
      } else if (esc == 'r') {
        ch = '\r';
      } else if (esc == 't') {
        ch = '\t';
      } else if (esc == 'u') {
        uint32_t u1 = 0;
        if (!jp_parse_hex4(p, &u1)) {
          free(buf);
          return false;
        }
        if (!out_str) {
          /* Any syntactically valid \uXXXX is valid RFC 8259 JSON when skipping values. */
          continue;
        }
        uint32_t cp = u1;
        if (u1 >= 0xD800u && u1 <= 0xDBFFu) {
          /* Surrogate pair required when decoding into UTF-8. */
          if (p->pos + 2 <= p->len && p->src[p->pos] == '\\' && p->src[p->pos + 1] == 'u') {
            p->pos += 2;
            uint32_t u2 = 0;
            if (!jp_parse_hex4(p, &u2) || u2 < 0xDC00u || u2 > 0xDFFFu) {
              free(buf);
              return false;
            }
            cp = 0x10000u + (((u1 - 0xD800u) << 10) | (u2 - 0xDC00u));
          } else {
            free(buf);
            return false;
          }
        } else if (u1 >= 0xDC00u && u1 <= 0xDFFFu) {
          free(buf);
          return false;
        }
        char utf8[4];
        size_t utf8_len = 0;
        if (!encode_utf8_cp(cp, utf8, &utf8_len) ||
            !buf_append(&buf, &len, &cap, utf8, utf8_len, max_out)) {
          free(buf);
          return false;
        }
        continue;
      } else {
        free(buf);
        return false;
      }
      if (out_str && !buf_append(&buf, &len, &cap, &ch, 1, max_out)) {
        free(buf);
        return false;
      }
    } else {
      size_t run_start = p->pos;
      while (p->pos < p->len) {
        unsigned char rc = (unsigned char)p->src[p->pos];
        if (rc == '"' || rc == '\\' || rc < 0x20u) break;
        p->pos++;
      }
      if (out_str &&
          !buf_append(&buf, &len, &cap, p->src + run_start, p->pos - run_start, max_out)) {
        free(buf);
        return false;
      }
    }
  }
  free(buf);
  return false;
}

/*
 * Parse any syntactically valid RFC 8259 object key string without heap
 * allocation. Captures short decoded ASCII keys (<= 31 bytes) into out; longer
 * or non-ASCII/surrogate keys still validate cleanly with *is_short = false so
 * arbitrary extension keys in params/payloads never fail request parsing.
 */
static bool jp_parse_short_key(JsonParser *p, char out[32], size_t *out_len, bool *is_short) {
  if (p->pos >= p->len || p->src[p->pos] != '"') return false;
  p->pos++;
  size_t len = 0;
  bool short_ok = true;

  while (p->pos < p->len) {
    unsigned char c = (unsigned char)p->src[p->pos];
    if (c == '"') {
      p->pos++;
      out[short_ok ? len : 0] = '\0';
      *out_len = short_ok ? len : 0;
      *is_short = short_ok;
      return true;
    }
    if (c < 0x20u) return false;
    if (c == '\\') {
      p->pos++;
      if (p->pos >= p->len) return false;
      char esc = p->src[p->pos++];
      char ch = 0;
      if (esc == '"' || esc == '\\' || esc == '/') {
        ch = esc;
      } else if (esc == 'b') {
        ch = '\b';
      } else if (esc == 'f') {
        ch = '\f';
      } else if (esc == 'n') {
        ch = '\n';
      } else if (esc == 'r') {
        ch = '\r';
      } else if (esc == 't') {
        ch = '\t';
      } else if (esc == 'u') {
        uint32_t u1 = 0;
        if (!jp_parse_hex4(p, &u1)) return false;
        if (u1 <= 0x7Fu && short_ok && len < 31) {
          out[len++] = (char)u1;
        } else {
          short_ok = false;
        }
        continue;
      } else {
        return false;
      }
      if (short_ok && len < 31) {
        out[len++] = ch;
      } else {
        short_ok = false;
      }
    } else {
      if (short_ok && c <= 0x7Fu && len < 31) {
        out[len++] = (char)c;
      } else {
        short_ok = false;
      }
      p->pos++;
    }
  }
  return false;
}

static bool key_equals(bool is_short, const char *key, size_t key_len, const char *lit,
                       size_t lit_len) {
  return is_short && key_len == lit_len && memcmp(key, lit, lit_len) == 0;
}

static bool jp_parse_number(JsonParser *p, double *out_num, size_t *raw_start, size_t *raw_len) {
  size_t start = p->pos;
  if (p->pos < p->len && p->src[p->pos] == '-') p->pos++;
  if (p->pos >= p->len) return false;
  if (p->src[p->pos] == '0') {
    p->pos++;
  } else if (p->src[p->pos] >= '1' && p->src[p->pos] <= '9') {
    while (p->pos < p->len && p->src[p->pos] >= '0' && p->src[p->pos] <= '9') p->pos++;
  } else {
    return false;
  }
  if (p->pos < p->len && p->src[p->pos] == '.') {
    p->pos++;
    if (p->pos >= p->len || p->src[p->pos] < '0' || p->src[p->pos] > '9') return false;
    while (p->pos < p->len && p->src[p->pos] >= '0' && p->src[p->pos] <= '9') p->pos++;
  }
  if (p->pos < p->len && (p->src[p->pos] == 'e' || p->src[p->pos] == 'E')) {
    p->pos++;
    if (p->pos < p->len && (p->src[p->pos] == '+' || p->src[p->pos] == '-')) p->pos++;
    if (p->pos >= p->len || p->src[p->pos] < '0' || p->src[p->pos] > '9') return false;
    while (p->pos < p->len && p->src[p->pos] >= '0' && p->src[p->pos] <= '9') p->pos++;
  }
  size_t nlen = p->pos - start;
  if (raw_start) *raw_start = start;
  if (raw_len) *raw_len = nlen;
  if (out_num) {
    char tmp[128];
    if (nlen >= sizeof(tmp)) return false;
    memcpy(tmp, p->src + start, nlen);
    tmp[nlen] = '\0';
    char *endptr = NULL;
    errno = 0;
    double v = strtod(tmp, &endptr);
    if (endptr != tmp + nlen || !isfinite(v)) return false;
    *out_num = v;
  }
  return true;
}

static bool jp_skip_value(JsonParser *p) {
  jp_skip_ws(p);
  if (p->pos >= p->len) return false;
  char c = p->src[p->pos];
  if (c == '"') {
    return jp_parse_string(p, NULL, NULL, 0, NULL, NULL);
  }
  if (c == '-' || (c >= '0' && c <= '9')) {
    return jp_parse_number(p, NULL, NULL, NULL);
  }
  if (c == 't') {
    if (p->pos + 4 <= p->len && memcmp(p->src + p->pos, "true", 4) == 0) {
      p->pos += 4;
      return true;
    }
    return false;
  }
  if (c == 'f') {
    if (p->pos + 5 <= p->len && memcmp(p->src + p->pos, "false", 5) == 0) {
      p->pos += 5;
      return true;
    }
    return false;
  }
  if (c == 'n') {
    if (p->pos + 4 <= p->len && memcmp(p->src + p->pos, "null", 4) == 0) {
      p->pos += 4;
      return true;
    }
    return false;
  }
  if (c == '[') {
    if (++p->depth > MAX_JSON_DEPTH) return false;
    p->pos++;
    jp_skip_ws(p);
    if (p->pos < p->len && p->src[p->pos] == ']') {
      p->pos++;
      p->depth--;
      return true;
    }
    while (true) {
      if (!jp_skip_value(p)) return false;
      jp_skip_ws(p);
      if (p->pos >= p->len) return false;
      if (p->src[p->pos] == ']') {
        p->pos++;
        p->depth--;
        return true;
      }
      if (p->src[p->pos] != ',') return false;
      p->pos++;
    }
  }
  if (c == '{') {
    if (++p->depth > MAX_JSON_DEPTH) return false;
    p->pos++;
    jp_skip_ws(p);
    if (p->pos < p->len && p->src[p->pos] == '}') {
      p->pos++;
      p->depth--;
      return true;
    }
    while (true) {
      jp_skip_ws(p);
      if (!jp_parse_string(p, NULL, NULL, 0, NULL, NULL)) return false;
      jp_skip_ws(p);
      if (p->pos >= p->len || p->src[p->pos] != ':') return false;
      p->pos++;
      if (!jp_skip_value(p)) return false;
      jp_skip_ws(p);
      if (p->pos >= p->len) return false;
      if (p->src[p->pos] == '}') {
        p->pos++;
        p->depth--;
        return true;
      }
      if (p->src[p->pos] != ',') return false;
      p->pos++;
    }
  }
  return false;
}

static bool jp_parse_id_value(JsonParser *p, RpcId *out, bool *was_invalid_type) {
  jp_skip_ws(p);
  if (p->pos >= p->len) return false;
  rpc_id_free(out);
  *was_invalid_type = false;

  char c = p->src[p->pos];
  if (c == '"') {
    char *decoded = NULL;
    size_t decoded_len = 0;
    size_t rstart = 0, rlen = 0;
    if (!jp_parse_string(p, &decoded, &decoded_len, 65536, &rstart, &rlen)) return false;
    char *raw = malloc(rlen + 1);
    if (!raw) {
      free(decoded);
      return false;
    }
    memcpy(raw, p->src + rstart, rlen);
    raw[rlen] = '\0';
    out->kind = ID_STRING;
    out->str = decoded;
    out->str_len = decoded_len;
    out->raw_json = raw;
    out->raw_len = rlen;
    return true;
  }
  if (c == '-' || (c >= '0' && c <= '9')) {
    double num = 0;
    size_t rstart = 0, rlen = 0;
    if (!jp_parse_number(p, &num, &rstart, &rlen)) return false;
    char *raw = malloc(rlen + 1);
    if (!raw) return false;
    memcpy(raw, p->src + rstart, rlen);
    raw[rlen] = '\0';
    out->kind = ID_NUMBER;
    out->num = num;
    out->raw_json = raw;
    out->raw_len = rlen;
    return true;
  }
  /* Syntactically valid non-string/non-number value (e.g. null, bool, array). */
  if (!jp_skip_value(p)) return false;
  *was_invalid_type = true;
  return true;
}

/* ============================================================================
 * Private connection.json reader (matches privateFiles.ts + localBridge.ts)
 * ============================================================================ */

typedef struct {
  uint16_t port;
  char path[32];
  char token[MAX_CONNECTION_BYTES + 1];
} BridgeConnection;

static const char *target_path(BridgeTarget target) {
  switch (target) {
    case TARGET_CAFE_CODE:
      return "/mcp";
    case TARGET_SCHEDULING:
      return "/mcp/scheduling";
    case TARGET_VISUALIZATIONS:
      return "/mcp/visualizations";
  }
  return "/mcp";
}

static const char *target_audience_name(BridgeTarget target) {
  switch (target) {
    case TARGET_CAFE_CODE:
      return "cafe-code";
    case TARGET_SCHEDULING:
      return "cafe-scheduling";
    case TARGET_VISUALIZATIONS:
      return "cafe-visualizations";
  }
  return "cafe-code";
}

static bool parse_loopback_url(const char *url, const char *expected_path, uint16_t *out_port) {
  static const char prefix[] = "http://127.0.0.1:";
  size_t plen = sizeof(prefix) - 1;
  if (strncmp(url, prefix, plen) != 0) return false;

  const char *q = url + plen;
  if (*q < '1' || *q > '9') return false;
  unsigned long port = 0;
  size_t digits = 0;
  while (*q >= '0' && *q <= '9') {
    if (++digits > 5) return false;
    port = port * 10ul + (unsigned long)(*q - '0');
    q++;
  }
  if (port == 0 || port > 65535ul) return false;
  if (strcmp(q, expected_path) != 0) return false;
  *out_port = (uint16_t)port;
  return true;
}

static bool read_bridge_connection(const char *connection_path, BridgeTarget target,
                                   BridgeConnection *out) {
  memset(out, 0, sizeof(*out));
  struct stat lst;
  if (lstat(connection_path, &lst) != 0) return false;
  if (!S_ISREG(lst.st_mode) || lst.st_nlink != 1) return false;

  int fd = open(connection_path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0) return false;

  struct stat fst;
  if (fstat(fd, &fst) != 0 || !S_ISREG(fst.st_mode) || fst.st_dev != lst.st_dev ||
      fst.st_ino != lst.st_ino || fst.st_nlink != 1 || fst.st_size < 0 ||
      (uint64_t)fst.st_size > MAX_CONNECTION_BYTES || fst.st_uid != geteuid() ||
      (fst.st_mode & 0077) != 0) {
    close(fd);
    return false;
  }

  size_t expected = (size_t)fst.st_size;
  char raw[MAX_CONNECTION_BYTES + 2];
  size_t total = 0;
  while (total < expected + 1) {
    ssize_t n = read(fd, raw + total, (expected + 1) - total);
    if (n < 0) {
      if (errno == EINTR) continue;
      close(fd);
      secure_zero(raw, sizeof(raw));
      return false;
    }
    if (n == 0) break;
    total += (size_t)n;
  }
  close(fd);

  if (total != expected || !is_valid_utf8((const unsigned char *)raw, total)) {
    secure_zero(raw, sizeof(raw));
    return false;
  }
  raw[total] = '\0';

  JsonParser p = {.src = raw, .len = total, .pos = 0, .depth = 0};
  jp_skip_ws(&p);
  if (p.pos >= p.len || p.src[p.pos] != '{') {
    secure_zero(raw, sizeof(raw));
    return false;
  }
  p.pos++;
  jp_skip_ws(&p);

  char *url = NULL;
  char *token = NULL;
  char *audience = NULL;
  size_t token_len = 0;
  bool ok = true;

  if (p.pos < p.len && p.src[p.pos] == '}') {
    p.pos++;
  } else {
    while (true) {
      jp_skip_ws(&p);
      char key[32];
      size_t key_len = 0;
      bool key_short = false;
      if (!jp_parse_short_key(&p, key, &key_len, &key_short)) {
        ok = false;
        break;
      }
      jp_skip_ws(&p);
      if (p.pos >= p.len || p.src[p.pos] != ':') {
        ok = false;
        break;
      }
      p.pos++;
      jp_skip_ws(&p);

      if (key_equals(key_short, key, key_len, "url", 3) && p.pos < p.len && p.src[p.pos] == '"') {
        free(url);
        url = NULL;
        ok = jp_parse_string(&p, &url, NULL, 2048, NULL, NULL);
      } else if (key_equals(key_short, key, key_len, "token", 5) && p.pos < p.len &&
                 p.src[p.pos] == '"') {
        if (token) {
          secure_zero(token, token_len);
          free(token);
          token = NULL;
          token_len = 0;
        }
        ok = jp_parse_string(&p, &token, &token_len, MAX_CONNECTION_BYTES, NULL, NULL);
      } else if (key_equals(key_short, key, key_len, "audience", 8) && p.pos < p.len &&
                 p.src[p.pos] == '"') {
        free(audience);
        audience = NULL;
        ok = jp_parse_string(&p, &audience, NULL, 256, NULL, NULL);
      } else {
        /* If url/token/audience appears with non-string type, invalidate it. */
        if (key_equals(key_short, key, key_len, "url", 3)) {
          free(url);
          url = NULL;
        } else if (key_equals(key_short, key, key_len, "token", 5)) {
          if (token) secure_zero(token, token_len);
          free(token);
          token = NULL;
          token_len = 0;
        } else if (key_equals(key_short, key, key_len, "audience", 8)) {
          free(audience);
          audience = NULL;
        }
        ok = jp_skip_value(&p);
      }
      if (!ok) break;
      jp_skip_ws(&p);
      if (p.pos >= p.len) {
        ok = false;
        break;
      }
      if (p.src[p.pos] == '}') {
        p.pos++;
        break;
      }
      if (p.src[p.pos] != ',') {
        ok = false;
        break;
      }
      p.pos++;
    }
  }
  jp_skip_ws(&p);
  if (p.pos != p.len) ok = false;

  const char *expected_path = target_path(target);
  uint16_t port = 0;
  if (ok) {
    if (!url || !token || token_len < 32 || token_len > MAX_CONNECTION_BYTES) {
      ok = false;
    } else if (!parse_loopback_url(url, expected_path, &port)) {
      ok = false;
    } else if (target != TARGET_CAFE_CODE &&
               (!audience || strcmp(audience, target_audience_name(target)) != 0)) {
      ok = false;
    } else {
      /* Reject header-injection control bytes in token. */
      for (size_t i = 0; i < token_len; i++) {
        unsigned char c = (unsigned char)token[i];
        if (c < 0x21u || c > 0x7Eu) {
          ok = false;
          break;
        }
      }
    }
  }

  if (ok) {
    out->port = port;
    snprintf(out->path, sizeof(out->path), "%s", expected_path);
    memcpy(out->token, token, token_len);
    out->token[token_len] = '\0';
  }

  free(url);
  if (token) {
    secure_zero(token, token_len);
    free(token);
  }
  free(audience);
  secure_zero(raw, sizeof(raw));
  return ok;
}

/* ============================================================================
 * Incoming JSON-RPC request parser & outgoing JSON-RPC response validator
 * ============================================================================ */

typedef struct {
  bool valid_request;
  RpcId id;
  bool is_cancelled_notification;
  RpcId cancelled_request_id;
  bool is_tools_call;
  bool is_initialize;
} ParsedRpcRequest;

static void parsed_rpc_request_free(ParsedRpcRequest *r) {
  rpc_id_free(&r->id);
  rpc_id_free(&r->cancelled_request_id);
  memset(r, 0, sizeof(*r));
}

static bool parse_params_request_id(JsonParser *p, RpcId *out) {
  jp_skip_ws(p);
  if (p->pos >= p->len || p->src[p->pos] != '{') return jp_skip_value(p);
  if (++p->depth > MAX_JSON_DEPTH) return false;
  p->pos++;
  jp_skip_ws(p);
  if (p->pos < p->len && p->src[p->pos] == '}') {
    p->pos++;
    p->depth--;
    return true;
  }
  while (true) {
    jp_skip_ws(p);
    char key[32];
    size_t key_len = 0;
    bool key_short = false;
    if (!jp_parse_short_key(p, key, &key_len, &key_short)) return false;
    jp_skip_ws(p);
    if (p->pos >= p->len || p->src[p->pos] != ':') return false;
    p->pos++;
    bool ok;
    if (key_equals(key_short, key, key_len, "requestId", 9)) {
      bool invalid_type = false;
      ok = jp_parse_id_value(p, out, &invalid_type);
      if (invalid_type) rpc_id_free(out);
    } else {
      ok = jp_skip_value(p);
    }
    if (!ok) return false;
    jp_skip_ws(p);
    if (p->pos >= p->len) return false;
    if (p->src[p->pos] == '}') {
      p->pos++;
      p->depth--;
      return true;
    }
    if (p->src[p->pos] != ',') return false;
    p->pos++;
  }
}

static void parse_rpc_request(const char *line, size_t len, ParsedRpcRequest *out) {
  memset(out, 0, sizeof(*out));
  if (!is_valid_utf8((const unsigned char *)line, len)) return;

  JsonParser p = {.src = line, .len = len, .pos = 0, .depth = 0};
  jp_skip_ws(&p);
  if (p.pos >= p.len || p.src[p.pos] != '{') return;
  p.pos++;
  jp_skip_ws(&p);

  bool jsonrpc_ok = false;
  bool has_method = false;
  bool has_invalid_id = false;
  char *method = NULL;
  size_t method_len = 0;
  bool ok = true;

  if (p.pos < p.len && p.src[p.pos] == '}') {
    p.pos++;
  } else {
    while (true) {
      jp_skip_ws(&p);
      char key[32];
      size_t key_len = 0;
      bool key_short = false;
      if (!jp_parse_short_key(&p, key, &key_len, &key_short)) {
        ok = false;
        break;
      }
      jp_skip_ws(&p);
      if (p.pos >= p.len || p.src[p.pos] != ':') {
        ok = false;
        break;
      }
      p.pos++;
      jp_skip_ws(&p);

      if (key_equals(key_short, key, key_len, "jsonrpc", 7)) {
        jsonrpc_ok = false;
        if (p.pos < p.len && p.src[p.pos] == '"') {
          char *val = NULL;
          size_t vlen = 0;
          ok = jp_parse_string(&p, &val, &vlen, 32, NULL, NULL);
          if (ok && vlen == 3 && memcmp(val, "2.0", 3) == 0) jsonrpc_ok = true;
          free(val);
        } else {
          ok = jp_skip_value(&p);
        }
      } else if (key_equals(key_short, key, key_len, "method", 6)) {
        free(method);
        method = NULL;
        method_len = 0;
        has_method = false;
        if (p.pos < p.len && p.src[p.pos] == '"') {
          ok = jp_parse_string(&p, &method, &method_len, 4096, NULL, NULL);
          if (ok) has_method = true;
        } else {
          ok = jp_skip_value(&p);
        }
      } else if (key_equals(key_short, key, key_len, "id", 2)) {
        ok = jp_parse_id_value(&p, &out->id, &has_invalid_id);
      } else if (key_equals(key_short, key, key_len, "params", 6)) {
        ok = parse_params_request_id(&p, &out->cancelled_request_id);
      } else {
        ok = jp_skip_value(&p);
      }
      if (!ok) break;
      jp_skip_ws(&p);
      if (p.pos >= p.len) {
        ok = false;
        break;
      }
      if (p.src[p.pos] == '}') {
        p.pos++;
        break;
      }
      if (p.src[p.pos] != ',') {
        ok = false;
        break;
      }
      p.pos++;
    }
  }
  jp_skip_ws(&p);
  if (!ok || p.pos != p.len || !jsonrpc_ok || !has_method || has_invalid_id) {
    free(method);
    parsed_rpc_request_free(out);
    return;
  }

  out->valid_request = true;
  out->is_cancelled_notification =
      (method_len == 23 && memcmp(method, "notifications/cancelled", 23) == 0);
  out->is_tools_call = (method_len == 10 && memcmp(method, "tools/call", 10) == 0);
  out->is_initialize = (method_len == 10 && memcmp(method, "initialize", 10) == 0);
  free(method);
}

static bool parse_result_protocol_version(JsonParser *p, char out_version[65]) {
  jp_skip_ws(p);
  if (p->pos >= p->len || p->src[p->pos] != '{') return jp_skip_value(p);
  if (++p->depth > MAX_JSON_DEPTH) return false;
  p->pos++;
  jp_skip_ws(p);
  if (p->pos < p->len && p->src[p->pos] == '}') {
    p->pos++;
    p->depth--;
    return true;
  }
  while (true) {
    jp_skip_ws(p);
    char key[32];
    size_t key_len = 0;
    bool key_short = false;
    if (!jp_parse_short_key(p, key, &key_len, &key_short)) return false;
    jp_skip_ws(p);
    if (p->pos >= p->len || p->src[p->pos] != ':') return false;
    p->pos++;
    jp_skip_ws(p);
    bool ok;
    if (key_equals(key_short, key, key_len, "protocolVersion", 15) && p->pos < p->len &&
        p->src[p->pos] == '"') {
      size_t saved_pos = p->pos;
      char *ver = NULL;
      size_t vlen = 0;
      if (jp_parse_string(p, &ver, &vlen, 64, NULL, NULL)) {
        if (vlen > 0 && vlen <= 64) {
          bool safe = true;
          for (size_t i = 0; i < vlen; i++) {
            unsigned char c = (unsigned char)ver[i];
            if (c < 0x21u || c > 0x7Eu) {
              safe = false;
              break;
            }
          }
          if (safe) {
            memcpy(out_version, ver, vlen);
            out_version[vlen] = '\0';
          }
        }
        free(ver);
        ok = true;
      } else {
        /* Still accept syntactically valid strings > 64 bytes without failing initialize. */
        p->pos = saved_pos;
        ok = jp_parse_string(p, NULL, NULL, 0, NULL, NULL);
      }
    } else {
      ok = jp_skip_value(p);
    }
    if (!ok) return false;
    jp_skip_ws(p);
    if (p->pos >= p->len) return false;
    if (p->src[p->pos] == '}') {
      p->pos++;
      p->depth--;
      return true;
    }
    if (p->src[p->pos] != ',') return false;
    p->pos++;
  }
}

static bool validate_rpc_response(const char *body, size_t len, const RpcId *expected_id,
                                  bool capture_protocol_version, char out_version[65]) {
  if (out_version) out_version[0] = '\0';
  if (!is_valid_utf8((const unsigned char *)body, len)) return false;

  JsonParser p = {.src = body, .len = len, .pos = 0, .depth = 0};
  jp_skip_ws(&p);
  if (p.pos >= p.len || p.src[p.pos] != '{') return false;
  p.pos++;
  jp_skip_ws(&p);

  bool jsonrpc_ok = false;
  bool has_invalid_id = false;
  RpcId resp_id;
  memset(&resp_id, 0, sizeof(resp_id));
  bool ok = true;

  if (p.pos < p.len && p.src[p.pos] == '}') {
    p.pos++;
  } else {
    while (true) {
      jp_skip_ws(&p);
      char key[32];
      size_t key_len = 0;
      bool key_short = false;
      if (!jp_parse_short_key(&p, key, &key_len, &key_short)) {
        ok = false;
        break;
      }
      jp_skip_ws(&p);
      if (p.pos >= p.len || p.src[p.pos] != ':') {
        ok = false;
        break;
      }
      p.pos++;
      jp_skip_ws(&p);

      if (key_equals(key_short, key, key_len, "jsonrpc", 7)) {
        jsonrpc_ok = false;
        if (p.pos < p.len && p.src[p.pos] == '"') {
          char *val = NULL;
          size_t vlen = 0;
          ok = jp_parse_string(&p, &val, &vlen, 32, NULL, NULL);
          if (ok && vlen == 3 && memcmp(val, "2.0", 3) == 0) jsonrpc_ok = true;
          free(val);
        } else {
          ok = jp_skip_value(&p);
        }
      } else if (key_equals(key_short, key, key_len, "id", 2)) {
        ok = jp_parse_id_value(&p, &resp_id, &has_invalid_id);
      } else if (capture_protocol_version && key_equals(key_short, key, key_len, "result", 6)) {
        ok = parse_result_protocol_version(&p, out_version);
      } else {
        ok = jp_skip_value(&p);
      }
      if (!ok) break;
      jp_skip_ws(&p);
      if (p.pos >= p.len) {
        ok = false;
        break;
      }
      if (p.src[p.pos] == '}') {
        p.pos++;
        break;
      }
      if (p.src[p.pos] != ',') {
        ok = false;
        break;
      }
      p.pos++;
    }
  }
  jp_skip_ws(&p);
  bool valid = ok && p.pos == p.len && jsonrpc_ok && !has_invalid_id &&
               rpc_id_equal(&resp_id, expected_id);
  rpc_id_free(&resp_id);
  return valid;
}

/* ============================================================================
 * Non-blocking stdout write queue
 * ============================================================================ */

static bool wq_reserve(WriteQueue *q, size_t extra) {
  if (q->failed) return false;
  if (q->sent > 0 && q->sent == q->len) {
    q->sent = 0;
    q->len = 0;
  } else if (q->sent > 0 && (q->sent > q->cap / 2 || extra > q->cap - q->len)) {
    size_t rem = q->len - q->sent;
    memmove(q->data, q->data + q->sent, rem);
    q->len = rem;
    q->sent = 0;
  }
  size_t pending = q->len - q->sent;
  if (extra > MAX_STDOUT_QUEUE_BYTES || pending > MAX_STDOUT_QUEUE_BYTES - extra) {
    q->failed = true;
    return false;
  }
  if (extra > SIZE_MAX - q->len) {
    q->failed = true;
    return false;
  }
  size_t need = q->len + extra;
  if (need <= q->cap) return true;
  size_t next = q->cap ? q->cap : 8192;
  while (next < need) {
    if (next > MAX_STDOUT_QUEUE_BYTES / 2u) {
      next = MAX_STDOUT_QUEUE_BYTES;
      break;
    }
    next *= 2;
  }
  if (next < need) next = need;
  char *grown = realloc(q->data, next);
  if (!grown) {
    q->failed = true;
    return false;
  }
  q->data = grown;
  q->cap = next;
  return true;
}

static bool wq_append(WriteQueue *q, const char *data, size_t len) {
  if (!wq_reserve(q, len)) return false;
  if (len > 0) memcpy(q->data + q->len, data, len);
  q->len += len;
  return true;
}

static bool wq_append_single_line_json(WriteQueue *q, const char *json, size_t len) {
  /* Strip any unquoted CR/LF so every stdout frame is strictly one NDJSON line. */
  if (len > MAX_MESSAGE_BYTES || !wq_reserve(q, len + 1)) {
    q->failed = true;
    return false;
  }
  bool in_str = false;
  bool escaped = false;
  char *dst = q->data + q->len;
  size_t out = 0;
  for (size_t i = 0; i < len; i++) {
    char c = json[i];
    if (in_str) {
      dst[out++] = c;
      if (escaped) {
        escaped = false;
      } else if (c == '\\') {
        escaped = true;
      } else if (c == '"') {
        in_str = false;
      }
    } else {
      if (c == '\r' || c == '\n') continue;
      if (c == '"') in_str = true;
      dst[out++] = c;
    }
  }
  dst[out++] = '\n';
  q->len += out;
  return true;
}

static bool wq_emit_error(WriteQueue *q, const RpcId *id, const char *fixed_message) {
  static const char prefix[] = "{\"jsonrpc\":\"2.0\",\"id\":";
  static const char mid[] = ",\"error\":{\"code\":-32000,\"message\":\"";
  static const char suffix[] = "\"}}\n";
  const char *id_json = (id && id->kind != ID_NONE && id->raw_json) ? id->raw_json : "null";
  size_t id_len = (id && id->kind != ID_NONE && id->raw_json) ? id->raw_len : 4;
  size_t msg_len = strlen(fixed_message);
  if (!wq_reserve(q, (sizeof(prefix) - 1) + id_len + (sizeof(mid) - 1) + msg_len +
                         (sizeof(suffix) - 1)))
    return false;
  return wq_append(q, prefix, sizeof(prefix) - 1) && wq_append(q, id_json, id_len) &&
         wq_append(q, mid, sizeof(mid) - 1) && wq_append(q, fixed_message, msg_len) &&
         wq_append(q, suffix, sizeof(suffix) - 1);
}

static bool wq_flush(WriteQueue *q, bool *stdout_broken) {
  while (q->sent < q->len) {
    ssize_t n = write(STDOUT_FILENO, q->data + q->sent, q->len - q->sent);
    if (n > 0) {
      q->sent += (size_t)n;
    } else if (n < 0 && errno == EINTR) {
      continue;
    } else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
      break;
    } else {
      *stdout_broken = true;
      return false;
    }
  }
  if (q->sent == q->len) {
    free(q->data);
    q->data = NULL;
    q->len = 0;
    q->sent = 0;
    q->cap = 0;
  }
  return true;
}

/* ============================================================================
 * HTTP/1.1 response header & body parser
 * ============================================================================ */

static bool ascii_ieq(const char *a, size_t alen, const char *b) {
  size_t blen = strlen(b);
  if (alen != blen) return false;
  for (size_t i = 0; i < alen; i++) {
    if (tolower((unsigned char)a[i]) != tolower((unsigned char)b[i])) return false;
  }
  return true;
}

static bool parse_strict_size(const char *s, size_t len, size_t *out) {
  if (len == 0) return false;
  size_t v = 0;
  for (size_t i = 0; i < len; i++) {
    if (s[i] < '0' || s[i] > '9') return false;
    size_t d = (size_t)(s[i] - '0');
    if (v > (MAX_MESSAGE_BYTES - d) / 10u) return false;
    v = v * 10u + d;
  }
  *out = v;
  return true;
}

static bool http_token_char(unsigned char c) {
  return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') ||
         (c >= 'a' && c <= 'z') || (c != 0 && strchr("!#$%&'*+-.^_`|~", c) != NULL);
}

static bool http_field_text(const char *first, const char *end) {
  for (const char *p = first; p < end; p++) {
    unsigned char c = (unsigned char)*p;
    if ((c < 0x20u && c != '\t') || c == 0x7fu) return false;
  }
  return true;
}

static bool parse_http_headers(RequestSlot *slot, const char *hdr, size_t hdr_len) {
  /* First line: HTTP/1.x NNN ... */
  const char *eol = strstr(hdr, "\r\n");
  if (!eol || (size_t)(eol - hdr) < 12) return false;
  if (memcmp(hdr, "HTTP/1.", 7) != 0 || (hdr[7] != '0' && hdr[7] != '1') || hdr[8] != ' ')
    return false;
  if (!isdigit((unsigned char)hdr[9]) || !isdigit((unsigned char)hdr[10]) ||
      !isdigit((unsigned char)hdr[11]))
    return false;
  if (eol - hdr > 12 && (hdr[12] != ' ' || !http_field_text(hdr + 13, eol))) return false;

  slot->status_code = (hdr[9] - '0') * 100 + (hdr[10] - '0') * 10 + (hdr[11] - '0');
  bool has_cl = false;
  size_t cl = 0;
  bool has_te = false;
  bool is_chunked = false;

  const char *p = eol + 2;
  const char *end = hdr + hdr_len;
  while (p < end) {
    const char *next = strstr(p, "\r\n");
    if (!next || next > end) break;
    if (next == p) break;
    const char *colon = memchr(p, ':', (size_t)(next - p));
    if (!colon) return false;
    size_t name_len = (size_t)(colon - p);
    if (name_len == 0) return false;
    for (const char *name = p; name < colon; name++) {
      if (!http_token_char((unsigned char)*name)) return false;
    }
    const char *vstart = colon + 1;
    if (!http_field_text(vstart, next)) return false;
    while (vstart < next && (*vstart == ' ' || *vstart == '\t')) vstart++;
    const char *vend = next;
    while (vend > vstart && (vend[-1] == ' ' || vend[-1] == '\t')) vend--;
    size_t vlen = (size_t)(vend - vstart);

    if (ascii_ieq(p, name_len, "content-length")) {
      size_t parsed = 0;
      if (!parse_strict_size(vstart, vlen, &parsed)) return false;
      if (has_cl && parsed != cl) return false;
      has_cl = true;
      cl = parsed;
    } else if (ascii_ieq(p, name_len, "transfer-encoding")) {
      /* Only a single plain RFC 9112 chunked transfer-coding is supported on loopback. */
      if (has_te || !ascii_ieq(vstart, vlen, "chunked")) return false;
      has_te = true;
      is_chunked = true;
    }
    p = next + 2;
  }

  /* RFC 9112 §6.3: refuse conflicting Transfer-Encoding + Content-Length. */
  if (has_te && has_cl) return false;

  if (slot->status_code == 204 || slot->status_code == 304) {
    slot->body_mode = BODY_CONTENT_LENGTH;
    slot->content_length = 0;
  } else if (is_chunked) {
    slot->body_mode = BODY_CHUNKED;
    slot->chunk_state = CHUNK_SIZE_LINE;
    slot->chunk_rem = 0;
    slot->chunk_line_len = 0;
    slot->chunk_in_ext = false;
    slot->chunk_seen_cr = false;
    slot->chunk_meta_bytes = 0;
    slot->trailer_crlf_state = 0;
  } else if (has_cl) {
    slot->body_mode = BODY_CONTENT_LENGTH;
    slot->content_length = cl;
  } else {
    slot->body_mode = BODY_EOF;
  }
  return true;
}

static bool slot_append_body(RequestSlot *slot, const char *data, size_t len) {
  if (len == 0) return true;
  if (len > MAX_MESSAGE_BYTES || slot->body_len > MAX_MESSAGE_BYTES - len) return false;
  size_t need = slot->body_len + len;
  if (need > slot->body_cap) {
    size_t next = slot->body_cap ? slot->body_cap : 4096u;
    while (next < need) {
      if (next > MAX_MESSAGE_BYTES / 2u) {
        next = MAX_MESSAGE_BYTES;
        break;
      }
      next *= 2u;
    }
    if (next < need) next = need;
    char *grown = realloc(slot->body_buf, next);
    if (!grown) return false;
    slot->body_buf = grown;
    slot->body_cap = next;
  }
  memcpy(slot->body_buf + slot->body_len, data, len);
  slot->body_len += len;
  return true;
}

/* Returns: 1 = complete, 0 = need more bytes, -1 = protocol/size error. */
static int feed_chunked_bytes(RequestSlot *slot, const char *data, size_t len) {
  size_t i = 0;
  while (i < len) {
    switch (slot->chunk_state) {
      case CHUNK_SIZE_LINE: {
        char c = data[i++];
        if (++slot->chunk_meta_bytes > MAX_HEADER_BYTES) return -1;
        if (slot->chunk_seen_cr) {
          if (c != '\n') return -1;
          size_t n = slot->chunk_line_len;
          while (n > 0 && (slot->chunk_line[n - 1] == ' ' || slot->chunk_line[n - 1] == '\t')) n--;
          if (n == 0) return -1;
          size_t chunk_size = 0;
          for (size_t k = 0; k < n; k++) {
            int d = hex_val(slot->chunk_line[k]);
            if (d < 0) return -1;
            if (chunk_size > (MAX_MESSAGE_BYTES - (size_t)d) / 16u) return -1;
            chunk_size = chunk_size * 16u + (size_t)d;
          }
          slot->chunk_line_len = 0;
          slot->chunk_in_ext = false;
          slot->chunk_seen_cr = false;
          if (chunk_size == 0) {
            slot->chunk_state = CHUNK_TRAILERS;
            slot->trailer_crlf_state = 2; /* Immediately accept empty trailer \r\n. */
          } else {
            if (chunk_size > MAX_MESSAGE_BYTES - slot->body_len) return -1;
            slot->chunk_rem = chunk_size;
            slot->chunk_state = CHUNK_DATA;
          }
        } else if (c == '\r') {
          slot->chunk_seen_cr = true;
        } else if (c == '\n') {
          return -1;
        } else if (c == ';') {
          slot->chunk_in_ext = true;
        } else if (!slot->chunk_in_ext) {
          if (slot->chunk_line_len >= sizeof(slot->chunk_line)) return -1;
          slot->chunk_line[slot->chunk_line_len++] = c;
        }
        break;
      }
      case CHUNK_DATA: {
        size_t take = len - i;
        if (take > slot->chunk_rem) take = slot->chunk_rem;
        if (!slot_append_body(slot, data + i, take)) return -1;
        i += take;
        slot->chunk_rem -= take;
        if (slot->chunk_rem == 0) slot->chunk_state = CHUNK_DATA_CR;
        break;
      }
      case CHUNK_DATA_CR: {
        if (data[i++] != '\r') return -1;
        slot->chunk_state = CHUNK_DATA_LF;
        break;
      }
      case CHUNK_DATA_LF: {
        if (data[i++] != '\n') return -1;
        slot->chunk_state = CHUNK_SIZE_LINE;
        break;
      }
      case CHUNK_TRAILERS: {
        char c = data[i++];
        if (++slot->chunk_meta_bytes > MAX_HEADER_BYTES) return -1;
        /* Wait for CRLF on an empty line (state 2 -> \r -> 3 -> \n -> DONE). */
        if (slot->trailer_crlf_state == 0) {
          if (c == '\n') return -1;
          slot->trailer_crlf_state = (c == '\r') ? 1 : 0;
        } else if (slot->trailer_crlf_state == 1) {
          if (c == '\n') {
            slot->trailer_crlf_state = 2;
          } else {
            return -1;
          }
        } else if (slot->trailer_crlf_state == 2) {
          if (c == '\r') {
            slot->trailer_crlf_state = 3;
          } else if (c == '\n') {
            return -1;
          } else {
            slot->trailer_crlf_state = 0;
          }
        } else if (slot->trailer_crlf_state == 3) {
          if (c == '\n') {
            slot->chunk_state = CHUNK_DONE;
            return (i == len) ? 1 : -1;
          }
          return -1;
        }
        break;
      }
      case CHUNK_DONE:
        return -1;
    }
  }
  return (slot->chunk_state == CHUNK_DONE) ? 1 : 0;
}

/* ============================================================================
 * Slot lifecycle & forwarding
 * ============================================================================ */

static void slot_reset(RequestSlot *slot) {
  if (slot->fd >= 0) {
    close(slot->fd);
    slot->fd = -1;
  }
  rpc_id_free(&slot->id);
  if (slot->req_buf) {
    secure_zero(slot->req_buf, slot->req_len);
    free(slot->req_buf);
  }
  free(slot->hdr_buf);
  free(slot->body_buf);
  memset(slot, 0, sizeof(*slot));
  slot->fd = -1;
  slot->state = SLOT_FREE;
}

static void slot_fail_transport(RequestSlot *slot, WriteQueue *wq, bool cancelled) {
  if (slot->id.kind != ID_NONE) {
    const char *msg =
        cancelled
            ? "Cafe MCP request was cancelled; already-started work may still finish."
            : (slot->request_started && slot->is_tools_call)
                  ? "The Cafe MCP connection was lost. The tool may have completed; check its result before repeating the action."
                  : "Cafe Code MCP is unavailable. Open the desktop app and check Settings \xe2\x86\x92 Cafe tools.";
    wq_emit_error(wq, &slot->id, msg);
  }
  slot_reset(slot);
}

static void slot_finish_response(RequestSlot *slot, WriteQueue *wq, char protocol_version[65]) {
  if (slot->status_code >= 300 && slot->status_code <= 399) {
    /* Redirects are rejected just like fetch(..., { redirect: "error" }). */
    slot_fail_transport(slot, wq, false);
    return;
  }
  if (slot->status_code < 200 || slot->status_code >= 300) {
    if (slot->id.kind != ID_NONE) {
      const char *msg =
          (slot->status_code == 403)
              ? "Cafe Code MCP is off or this connection is not authorized."
              : "Cafe Code MCP is unavailable. Check Settings \xe2\x86\x92 Cafe tools in the desktop app.";
      wq_emit_error(wq, &slot->id, msg);
    }
    slot_reset(slot);
    return;
  }

  if (slot->id.kind == ID_NONE) {
    /* Notification (no JSON-RPC id): no stdout reply. */
    slot_reset(slot);
    return;
  }

  char negotiated[65];
  negotiated[0] = '\0';
  if (!slot->body_buf ||
      !validate_rpc_response(slot->body_buf, slot->body_len, &slot->id, slot->is_initialize,
                             negotiated)) {
    slot_fail_transport(slot, wq, false);
    return;
  }
  if (slot->is_initialize && negotiated[0] != '\0') {
    snprintf(protocol_version, 65, "%s", negotiated);
  }
  wq_append_single_line_json(wq, slot->body_buf, slot->body_len);
  slot_reset(slot);
}

static bool slot_start(RequestSlot *slot, const char *connection_path, BridgeTarget target,
                       const char *protocol_version, ParsedRpcRequest *req, const char *body,
                       size_t body_len, WriteQueue *wq) {
  slot_reset(slot);
  slot->id = req->id;
  memset(&req->id, 0, sizeof(req->id));
  slot->is_tools_call = req->is_tools_call;
  slot->is_initialize = req->is_initialize;
  slot->request_started = false;

  BridgeConnection conn;
  if (!read_bridge_connection(connection_path, target, &conn)) {
    slot_fail_transport(slot, wq, false);
    return false;
  }
  slot->request_started = true;

  /* Trim trailing CR/LF from line before sending as HTTP body. */
  while (body_len > 0 && (body[body_len - 1] == '\r' || body[body_len - 1] == '\n')) body_len--;

  size_t hdr_max = 512u + strlen(conn.path) + strlen(conn.token) + strlen(protocol_version);
  if (body_len > SIZE_MAX - hdr_max) {
    secure_zero(&conn, sizeof(conn));
    slot_fail_transport(slot, wq, false);
    return false;
  }
  char *req_buf = malloc(hdr_max + body_len);
  if (!req_buf) {
    secure_zero(&conn, sizeof(conn));
    slot_fail_transport(slot, wq, false);
    return false;
  }
  int hdr_written = snprintf(
      req_buf, hdr_max,
      "POST %s HTTP/1.1\r\n"
      "Host: 127.0.0.1:%u\r\n"
      "Content-Type: application/json\r\n"
      "Accept: application/json, text/event-stream\r\n"
      "Authorization: Bearer %s\r\n"
      "MCP-Protocol-Version: %s\r\n"
      "Content-Length: %zu\r\n"
      "Connection: close\r\n"
      "\r\n",
      conn.path, (unsigned)conn.port, conn.token, protocol_version, body_len);
  uint16_t port = conn.port;
  secure_zero(&conn, sizeof(conn));
  if (hdr_written < 0 || (size_t)hdr_written >= hdr_max) {
    free(req_buf);
    slot_fail_transport(slot, wq, false);
    return false;
  }
  memcpy(req_buf + (size_t)hdr_written, body, body_len);

  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0 || !set_nonblocking_cloexec(fd)) {
    if (fd >= 0) close(fd);
    secure_zero(req_buf, (size_t)hdr_written + body_len);
    free(req_buf);
    slot_fail_transport(slot, wq, false);
    return false;
  }

  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_port = htons(port);
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);

  int rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
  if (rc < 0 && errno != EINPROGRESS && errno != EINTR) {
    close(fd);
    secure_zero(req_buf, (size_t)hdr_written + body_len);
    free(req_buf);
    slot_fail_transport(slot, wq, false);
    return false;
  }

  slot->fd = fd;
  slot->req_buf = req_buf;
  slot->req_len = (size_t)hdr_written + body_len;
  slot->req_sent = 0;
  slot->state = (rc == 0) ? SLOT_WRITING : SLOT_CONNECTING;
  slot->last_activity_ms = monotonic_ms();
  return true;
}

static void slot_handle_writable(RequestSlot *slot, WriteQueue *wq) {
  if (slot->state == SLOT_CONNECTING) {
    int err = 0;
    socklen_t elen = sizeof(err);
    if (getsockopt(slot->fd, SOL_SOCKET, SO_ERROR, &err, &elen) != 0 || err != 0) {
      slot_fail_transport(slot, wq, false);
      return;
    }
    slot->state = SLOT_WRITING;
    slot->last_activity_ms = monotonic_ms();
  }

  while (slot->state == SLOT_WRITING && slot->req_sent < slot->req_len) {
    ssize_t n = send(slot->fd, slot->req_buf + slot->req_sent, slot->req_len - slot->req_sent, 0);
    if (n > 0) {
      slot->req_sent += (size_t)n;
      slot->last_activity_ms = monotonic_ms();
    } else if (n < 0 && errno == EINTR) {
      continue;
    } else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
      return;
    } else {
      slot_fail_transport(slot, wq, false);
      return;
    }
  }

  if (slot->state == SLOT_WRITING && slot->req_sent == slot->req_len) {
    secure_zero(slot->req_buf, slot->req_len);
    free(slot->req_buf);
    slot->req_buf = NULL;
    slot->req_len = 0;
    slot->req_sent = 0;
    slot->state = SLOT_READING;
  }
}

static void slot_handle_readable(RequestSlot *slot, WriteQueue *wq, char protocol_version[65]) {
  char chunk[16384];
  while (slot->state == SLOT_READING) {
    ssize_t n = recv(slot->fd, chunk, sizeof(chunk), 0);
    if (n < 0) {
      if (errno == EINTR) continue;
      if (errno == EAGAIN || errno == EWOULDBLOCK) return;
      slot_fail_transport(slot, wq, false);
      return;
    }
    if (n == 0) {
      /* Peer closed connection. */
      if (!slot->headers_done) {
        slot_fail_transport(slot, wq, false);
        return;
      }
      if (slot->body_mode == BODY_EOF ||
          (slot->body_mode == BODY_CONTENT_LENGTH && slot->body_len == slot->content_length) ||
          (slot->body_mode == BODY_CHUNKED && slot->chunk_state == CHUNK_DONE)) {
        slot_finish_response(slot, wq, protocol_version);
      } else {
        slot_fail_transport(slot, wq, false);
      }
      return;
    }

    slot->last_activity_ms = monotonic_ms();
    const char *data = chunk;
    size_t dlen = (size_t)n;

    if (!slot->headers_done) {
      if (dlen > MAX_HEADER_BYTES || slot->hdr_len > MAX_HEADER_BYTES - dlen) {
        /* Header block might still end inside this chunk; check combined buffer. */
        size_t take = MAX_HEADER_BYTES - slot->hdr_len;
        if (!buf_append(&slot->hdr_buf, &slot->hdr_len, &slot->hdr_cap, data, take,
                        MAX_HEADER_BYTES)) {
          slot_fail_transport(slot, wq, false);
          return;
        }
        char *sep = strstr(slot->hdr_buf, "\r\n\r\n");
        if (!sep) {
          slot_fail_transport(slot, wq, false);
          return;
        }
        size_t header_end = (size_t)(sep - slot->hdr_buf) + 4u;
        if (!parse_http_headers(slot, slot->hdr_buf, header_end)) {
          slot_fail_transport(slot, wq, false);
          return;
        }
        slot->headers_done = true;
        size_t leftover_in_hdr = slot->hdr_len - header_end;
        /* Process leftover bytes from hdr_buf, then remaining bytes from chunk. */
        char *saved_hdr = slot->hdr_buf;
        slot->hdr_buf = NULL;
        slot->hdr_len = 0;
        slot->hdr_cap = 0;
        const char *rem1 = saved_hdr + header_end;
        size_t rem1_len = leftover_in_hdr;
        const char *rem2 = data + take;
        size_t rem2_len = dlen - take;

        /* Non-2xx does not need the response body (matches localBridge.ts). */
        if (slot->status_code < 200 || slot->status_code >= 300) {
          free(saved_hdr);
          slot_finish_response(slot, wq, protocol_version);
          return;
        }

        /* Feed rem1 then rem2; reject trailing bytes in rem2 if rem1 completes the body. */
        const char *parts[2] = {rem1, rem2};
        size_t plens[2] = {rem1_len, rem2_len};
        for (int pi = 0; pi < 2 && slot->state == SLOT_READING; pi++) {
          if (plens[pi] == 0) continue;
          if (slot->body_mode == BODY_CONTENT_LENGTH) {
            if (plens[pi] > slot->content_length - slot->body_len ||
                !slot_append_body(slot, parts[pi], plens[pi])) {
              free(saved_hdr);
              slot_fail_transport(slot, wq, false);
              return;
            }
            if (slot->body_len == slot->content_length) {
              free(saved_hdr);
              if (pi == 0 && rem2_len > 0) {
                slot_fail_transport(slot, wq, false);
              } else {
                slot_finish_response(slot, wq, protocol_version);
              }
              return;
            }
          } else if (slot->body_mode == BODY_CHUNKED) {
            int cr = feed_chunked_bytes(slot, parts[pi], plens[pi]);
            if (cr < 0) {
              free(saved_hdr);
              slot_fail_transport(slot, wq, false);
              return;
            }
            if (cr > 0) {
              free(saved_hdr);
              if (pi == 0 && rem2_len > 0) {
                slot_fail_transport(slot, wq, false);
              } else {
                slot_finish_response(slot, wq, protocol_version);
              }
              return;
            }
          } else {
            if (!slot_append_body(slot, parts[pi], plens[pi])) {
              free(saved_hdr);
              slot_fail_transport(slot, wq, false);
              return;
            }
          }
        }
        free(saved_hdr);
        if (slot->state == SLOT_READING &&
            slot->body_mode == BODY_CONTENT_LENGTH && slot->content_length == 0) {
          slot_finish_response(slot, wq, protocol_version);
          return;
        }
        continue;
      }

      if (!buf_append(&slot->hdr_buf, &slot->hdr_len, &slot->hdr_cap, data, dlen,
                      MAX_HEADER_BYTES)) {
        slot_fail_transport(slot, wq, false);
        return;
      }
      char *sep = strstr(slot->hdr_buf, "\r\n\r\n");
      if (!sep) {
        if (slot->hdr_len >= MAX_HEADER_BYTES) {
          slot_fail_transport(slot, wq, false);
          return;
        }
        continue;
      }

      size_t header_end = (size_t)(sep - slot->hdr_buf) + 4u;
      if (!parse_http_headers(slot, slot->hdr_buf, header_end)) {
        slot_fail_transport(slot, wq, false);
        return;
      }
      slot->headers_done = true;

      /* Non-2xx does not need the response body (matches localBridge.ts). */
      if (slot->status_code < 200 || slot->status_code >= 300) {
        slot_finish_response(slot, wq, protocol_version);
        return;
      }
      size_t leftover = slot->hdr_len - header_end;
      if (slot->body_mode == BODY_CONTENT_LENGTH && slot->content_length == 0) {
        if (leftover > 0) {
          slot_fail_transport(slot, wq, false);
        } else {
          slot_finish_response(slot, wq, protocol_version);
        }
        return;
      }

      char *saved_hdr = slot->hdr_buf;
      slot->hdr_buf = NULL;
      slot->hdr_len = 0;
      slot->hdr_cap = 0;

      if (leftover > 0) {
        const char *rem = saved_hdr + header_end;
        if (slot->body_mode == BODY_CONTENT_LENGTH) {
          if (leftover > slot->content_length - slot->body_len ||
              !slot_append_body(slot, rem, leftover)) {
            free(saved_hdr);
            slot_fail_transport(slot, wq, false);
            return;
          }
          if (slot->body_len == slot->content_length) {
            free(saved_hdr);
            slot_finish_response(slot, wq, protocol_version);
            return;
          }
        } else if (slot->body_mode == BODY_CHUNKED) {
          int cr = feed_chunked_bytes(slot, rem, leftover);
          free(saved_hdr);
          if (cr < 0) {
            slot_fail_transport(slot, wq, false);
            return;
          }
          if (cr > 0) {
            slot_finish_response(slot, wq, protocol_version);
            return;
          }
          continue;
        } else {
          if (!slot_append_body(slot, rem, leftover)) {
            free(saved_hdr);
            slot_fail_transport(slot, wq, false);
            return;
          }
        }
      }
      free(saved_hdr);
      continue;
    }

    /* Headers already done: stream directly into body. */
    if (slot->body_mode == BODY_CONTENT_LENGTH) {
      if (dlen > slot->content_length - slot->body_len || !slot_append_body(slot, data, dlen)) {
        slot_fail_transport(slot, wq, false);
        return;
      }
      if (slot->body_len == slot->content_length) {
        slot_finish_response(slot, wq, protocol_version);
        return;
      }
    } else if (slot->body_mode == BODY_CHUNKED) {
      int cr = feed_chunked_bytes(slot, data, dlen);
      if (cr < 0) {
        slot_fail_transport(slot, wq, false);
        return;
      }
      if (cr > 0) {
        slot_finish_response(slot, wq, protocol_version);
        return;
      }
    } else {
      if (!slot_append_body(slot, data, dlen)) {
        slot_fail_transport(slot, wq, false);
        return;
      }
    }
  }
}

/* ============================================================================
 * Main event loop
 * ============================================================================ */

static const char *usage_message(BridgeTarget target) {
  switch (target) {
    case TARGET_CAFE_CODE:
      return "Usage: cafe-mcp-bridge <target> <private-connection-file>\n";
    case TARGET_SCHEDULING:
      return "Scheduled follow-ups require a Cafe session connection.\n";
    case TARGET_VISUALIZATIONS:
      return "Visualizations require a Cafe session connection.\n";
  }
  return "Usage: cafe-mcp-bridge <target> <private-connection-file>\n";
}

static const char *fatal_message(BridgeTarget target) {
  switch (target) {
    case TARGET_CAFE_CODE:
      return "Cafe MCP bridge stopped. Check Settings \xe2\x86\x92 MCP in Cafe Code.\n";
    case TARGET_SCHEDULING:
      return "The Cafe scheduling session disconnected. Resume the chat to reconnect.\n";
    case TARGET_VISUALIZATIONS:
      return "The Cafe visualization session disconnected. Resume the chat to reconnect.\n";
  }
  return "Cafe MCP bridge stopped. Check Settings \xe2\x86\x92 MCP in Cafe Code.\n";
}

static bool is_blank_line(const char *s, size_t len) {
  for (size_t i = 0; i < len; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c != ' ' && c != '\t' && c != '\r' && c != '\n') return false;
  }
  return true;
}

static void process_stdin_line(const char *line, size_t len, const char *connection_path,
                               BridgeTarget target, char protocol_version[65],
                               RequestSlot slots[MAX_IN_FLIGHT], WriteQueue *wq) {
  if (is_blank_line(line, len)) return;

  ParsedRpcRequest req;
  parse_rpc_request(line, len, &req);
  if (!req.valid_request) {
    wq_emit_error(wq, NULL, "Invalid MCP request.");
    parsed_rpc_request_free(&req);
    return;
  }

  if (req.is_cancelled_notification) {
    if (req.cancelled_request_id.kind != ID_NONE) {
      for (int i = 0; i < MAX_IN_FLIGHT; i++) {
        if (slots[i].state != SLOT_FREE &&
            rpc_id_equal(&slots[i].id, &req.cancelled_request_id)) {
          slot_fail_transport(&slots[i], wq, true);
          break;
        }
      }
    }
    parsed_rpc_request_free(&req);
    return;
  }

  int free_idx = -1;
  bool duplicate = false;
  for (int i = 0; i < MAX_IN_FLIGHT; i++) {
    if (slots[i].state == SLOT_FREE) {
      if (free_idx < 0) free_idx = i;
    } else if (req.id.kind != ID_NONE && rpc_id_equal(&slots[i].id, &req.id)) {
      duplicate = true;
    }
  }

  if (free_idx < 0 || duplicate) {
    if (req.id.kind != ID_NONE) {
      wq_emit_error(wq, &req.id, "Cafe MCP is busy. Wait for the pending requests.");
    }
    parsed_rpc_request_free(&req);
    return;
  }

  slot_start(&slots[free_idx], connection_path, target, protocol_version, &req, line, len, wq);
  parsed_rpc_request_free(&req);
}

int main(int argc, char **argv) {
  signal(SIGPIPE, SIG_IGN);

  if (argc == 2 && argv[1] && strcmp(argv[1], "--probe") == 0) {
    /* Confirm host loopback TCP socket + non-blocking/cloexec support before advertising readiness. */
    int probe_fd = socket(AF_INET, SOCK_STREAM, 0);
    if (probe_fd < 0) return 1;
    bool sock_ok = set_nonblocking_cloexec(probe_fd);
    close(probe_fd);
    if (!sock_ok) return 1;
    static const char probe_reply[] = "cafe-mcp-bridge-v1\n";
    size_t off = 0;
    size_t total = sizeof(probe_reply) - 1;
    while (off < total) {
      ssize_t n = write(STDOUT_FILENO, probe_reply + off, total - off);
      if (n < 0) {
        if (errno == EINTR) continue;
        return 1;
      }
      off += (size_t)n;
    }
    return 0;
  }

  if (argc != 3 || !argv[1] || !argv[2] || argv[2][0] == '\0') {
    write_stderr_fixed(usage_message(TARGET_CAFE_CODE));
    return 1;
  }

  BridgeTarget target;
  if (strcmp(argv[1], "cafe-code") == 0) {
    target = TARGET_CAFE_CODE;
  } else if (strcmp(argv[1], "cafe-scheduling") == 0) {
    target = TARGET_SCHEDULING;
  } else if (strcmp(argv[1], "cafe-visualizations") == 0) {
    target = TARGET_VISUALIZATIONS;
  } else {
    write_stderr_fixed(usage_message(TARGET_CAFE_CODE));
    return 1;
  }
  const char *connection_path = argv[2];

  if (!set_nonblocking_cloexec(STDIN_FILENO) || !set_nonblocking_cloexec(STDOUT_FILENO)) {
    write_stderr_fixed(fatal_message(target));
    return 1;
  }

  RequestSlot slots[MAX_IN_FLIGHT];
  for (int i = 0; i < MAX_IN_FLIGHT; i++) {
    memset(&slots[i], 0, sizeof(slots[i]));
    slots[i].fd = -1;
    slots[i].state = SLOT_FREE;
  }

  WriteQueue wq = {0};
  char protocol_version[65];
  snprintf(protocol_version, sizeof(protocol_version), "2025-03-26");

  char *line_buf = malloc(INITIAL_LINE_CAPACITY);
  if (!line_buf) {
    write_stderr_fixed(fatal_message(target));
    return 1;
  }
  size_t line_cap = INITIAL_LINE_CAPACITY;
  size_t line_used = 0;

  bool stdin_eof = false;
  bool stdout_broken = false;
  bool fatal_error = false;

  while (!stdin_eof && !stdout_broken && !fatal_error) {
    struct pollfd fds[2 + MAX_IN_FLIGHT];
    int slot_for_fd[2 + MAX_IN_FLIGHT];
    nfds_t nfds = 0;
    bool output_pressured = (wq.len - wq.sent) >= MAX_STDOUT_BACKPRESSURE;

    /* Keep the platform EOF filter armed under backpressure without consuming
     * more frames or requesting ordinary readable-data wakeups. */
    int stdin_poll_idx = (int)nfds;
    fds[nfds].fd = STDIN_FILENO;
    fds[nfds].events = output_pressured ? (short)STDIN_HUP_EVENTS
                                        : (short)(POLLIN | STDIN_HUP_EVENTS);
    fds[nfds].revents = 0;
    slot_for_fd[nfds] = -1;
    nfds++;

    /* Monitor stdout for POLLOUT when queued, and always detect POLLERR/POLLHUP. */
    int stdout_poll_idx = (int)nfds;
    fds[nfds].fd = STDOUT_FILENO;
    fds[nfds].events = (wq.sent < wq.len) ? POLLOUT : 0;
    fds[nfds].revents = 0;
    slot_for_fd[nfds] = -1;
    nfds++;

    int poll_timeout_ms = -1;
#if defined(__APPLE__)
    /* Darwin poll uses a one-shot read filter. Ordinary buffered input can
     * consume it before the peer closes; re-arm while the output is blocked. */
    if (output_pressured) poll_timeout_ms = 250;
#endif
    int64_t now_ms = 0;
    for (int i = 0; i < MAX_IN_FLIGHT; i++) {
      if (slots[i].state == SLOT_FREE || slots[i].fd < 0) continue;
      if (now_ms == 0) now_ms = monotonic_ms();
      int64_t elapsed = (now_ms >= slots[i].last_activity_ms)
                            ? (now_ms - slots[i].last_activity_ms)
                            : 0;
      int64_t limit = slot_timeout_ms(&slots[i]);
      int64_t remaining = (elapsed >= limit) ? 0 : (limit - elapsed);
      int rem_ms = (remaining > (int64_t)INT_MAX) ? INT_MAX : (int)remaining;
      if (poll_timeout_ms < 0 || rem_ms < poll_timeout_ms) poll_timeout_ms = rem_ms;

      /* Pause reading completed/streaming responses while stdout queue is above
       * the 16 MiB high-water mark so any next max-size response fits within
       * MAX_STDOUT_QUEUE_BYTES without ever dropping replies. */
      if (slots[i].state == SLOT_READING && output_pressured) continue;
      fds[nfds].fd = slots[i].fd;
      fds[nfds].events =
          (slots[i].state == SLOT_CONNECTING || slots[i].state == SLOT_WRITING) ? POLLOUT : POLLIN;
      fds[nfds].revents = 0;
      slot_for_fd[nfds] = i;
      nfds++;
    }

    int ready = poll(fds, nfds, poll_timeout_ms);
    if (ready < 0) {
      if (errno == EINTR) continue;
      fatal_error = true;
      break;
    }
    if (output_pressured && (fds[stdin_poll_idx].revents & STDIN_EOF_REVENTS)) {
      stdin_eof = true;
      break;
    }

    /* 1. Handle stdout errors/drain first to relieve backpressure. */
    if (fds[stdout_poll_idx].revents & (POLLERR | POLLHUP | POLLNVAL)) {
      stdout_broken = true;
      break;
    }
    if (fds[stdout_poll_idx].revents & POLLOUT) {
      if (!wq_flush(&wq, &stdout_broken)) break;
    }

    /* 2. Handle active HTTP sockets and enforce per-slot monotonic deadlines. */
    for (nfds_t idx = 0; idx < nfds; idx++) {
      int si = slot_for_fd[idx];
      if (si < 0 || fds[idx].revents == 0) continue;
      RequestSlot *slot = &slots[si];
      if (slot->state == SLOT_FREE) continue;
      short rev = fds[idx].revents;
      if (slot->state == SLOT_CONNECTING || slot->state == SLOT_WRITING) {
        if (rev & (POLLOUT | POLLERR | POLLHUP)) {
          slot_handle_writable(slot, &wq);
        }
      } else if (slot->state == SLOT_READING) {
        if ((wq.len - wq.sent) >= MAX_STDOUT_BACKPRESSURE) continue;
        if (rev & (POLLIN | POLLHUP | POLLERR)) {
          slot_handle_readable(slot, &wq, protocol_version);
        }
      }
      if (wq.failed) {
        fatal_error = true;
        break;
      }
    }
    if (fatal_error) break;

    if (poll_timeout_ms >= 0) {
      int64_t check_ms = monotonic_ms();
      for (int i = 0; i < MAX_IN_FLIGHT; i++) {
        if (slots[i].state == SLOT_FREE) continue;
        int64_t elapsed = (check_ms >= slots[i].last_activity_ms)
                              ? (check_ms - slots[i].last_activity_ms)
                              : 0;
        if (elapsed >= slot_timeout_ms(&slots[i])) {
          slot_fail_transport(&slots[i], &wq, false);
          if (wq.failed) {
            fatal_error = true;
            break;
          }
        }
      }
      if (fatal_error) break;
    }

    /* 3. Handle stdin closure/errors even while output-pressured, and reads when below watermark. */
    short stdin_rev = fds[stdin_poll_idx].revents;
    if (stdin_rev & (POLLERR | POLLNVAL)) {
      fatal_error = true;
    } else if ((wq.len - wq.sent) >= MAX_STDOUT_BACKPRESSURE) {
      if (stdin_rev & STDIN_EOF_REVENTS) {
        stdin_eof = true;
      }
    } else if (stdin_rev & (POLLIN | STDIN_EOF_REVENTS)) {
      char inbuf[16384];
      while (!stdin_eof && !fatal_error && !stdout_broken &&
             (wq.len - wq.sent) < MAX_STDOUT_BACKPRESSURE) {
        ssize_t n = read(STDIN_FILENO, inbuf, sizeof(inbuf));
        if (n < 0) {
          if (errno == EINTR) continue;
          if (errno == EAGAIN || errno == EWOULDBLOCK) break;
          fatal_error = true;
          break;
        }
        if (n == 0) {
          stdin_eof = true;
          break;
        }

        size_t offset = 0;
        size_t chunk_len = (size_t)n;
        while (offset < chunk_len) {
          const char *nl = memchr(inbuf + offset, '\n', chunk_len - offset);
          size_t seg_end = nl ? (size_t)(nl - inbuf) : chunk_len;
          size_t seg_len = seg_end - offset;

          if (seg_len > MAX_MESSAGE_BYTES || line_used > MAX_MESSAGE_BYTES - seg_len) {
            fatal_error = true;
            break;
          }
          size_t required = line_used + seg_len;
          if (required > line_cap) {
            size_t next = line_cap;
            while (next < required) {
              if (next > MAX_MESSAGE_BYTES / 2u) {
                next = MAX_MESSAGE_BYTES;
                break;
              }
              next *= 2u;
            }
            if (next < required) next = required;
            char *grown = realloc(line_buf, next);
            if (!grown) {
              fatal_error = true;
              break;
            }
            line_buf = grown;
            line_cap = next;
          }
          if (seg_len > 0) memcpy(line_buf + line_used, inbuf + offset, seg_len);
          line_used = required;
          offset = seg_end + 1;

          if (!nl) break;

          process_stdin_line(line_buf, line_used, connection_path, target, protocol_version, slots,
                             &wq);
          line_used = 0;
          if (line_cap > INITIAL_LINE_CAPACITY) {
            char *shrunk = malloc(INITIAL_LINE_CAPACITY);
            if (shrunk) {
              free(line_buf);
              line_buf = shrunk;
              line_cap = INITIAL_LINE_CAPACITY;
            }
          }
          if (wq.failed) {
            fatal_error = true;
            break;
          }
        }
      }
    }

    /* Opportunistically flush newly queued replies without waiting another poll(). */
    if (!stdout_broken && !fatal_error && wq.sent < wq.len) {
      wq_flush(&wq, &stdout_broken);
    }
  }

  /*
   * EOF, broken stdout, or fatal input error: immediately close every
   * in-flight HTTP socket so the backend aborts orphaned work promptly.
   */
  for (int i = 0; i < MAX_IN_FLIGHT; i++) {
    if (slots[i].state != SLOT_FREE) {
      if (!stdout_broken && !fatal_error && !wq.failed) {
        slot_fail_transport(&slots[i], &wq, true);
        if (wq.failed) fatal_error = true;
      } else {
        slot_reset(&slots[i]);
      }
    }
  }

  /* Drain already-queued stdout replies when exiting cleanly on EOF. */
  while (!stdout_broken && !fatal_error && wq.sent < wq.len) {
    if (!wq_flush(&wq, &stdout_broken)) break;
    if (wq.sent >= wq.len) break;
    struct pollfd pfd = {.fd = STDOUT_FILENO, .events = POLLOUT, .revents = 0};
    int r = poll(&pfd, 1, 2000);
    if (r <= 0 || (pfd.revents & (POLLERR | POLLHUP | POLLNVAL))) break;
  }

  free(wq.data);
  free(line_buf);

  if (fatal_error) {
    write_stderr_fixed(fatal_message(target));
    return 1;
  }
  return 0;
}
