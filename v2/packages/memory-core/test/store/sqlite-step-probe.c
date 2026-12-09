#include <sqlite3ext.h>

static const sqlite3_api_routines *sqlite;

static int measuring;
static int steps;

static int profile(unsigned event, void *context, void *statement, void *elapsed) {
  int count = sqlite->stmt_status(statement, SQLITE_STMTSTATUS_VM_STEP, 1);
  if (measuring) {
    steps += count;
  }
  return 0;
}

void l1_begin_probe(void) {
  steps = 0;
  measuring = 1;
}

int l1_end_probe(void) {
  measuring = 0;
  return steps;
}

int sqlite3_l1stepprobe_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
  sqlite = api;
  return sqlite->trace_v2(db, SQLITE_TRACE_PROFILE, profile, 0);
}
