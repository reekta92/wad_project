package backup

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func client(t *testing.T, program string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "pg_dump")
	if err := os.WriteFile(path, []byte("#!/bin/sh\nset -eu\n"+program), 0700); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestArchiveIsCompletedProtectedAndCleanedAfterDelivery(t *testing.T) {
	pgDump := client(t, `test -z "${EXAM_OWNER_PASSWORD:-}"
test -z "${KEYCLOAK_DB_PASSWORD:-}"
test -z "${PGPASSWORD:-}"
test -z "${PGDATABASE:-}"
printf '%s\n' "$@" | grep -Fxq -- '--dbname=postgres://exam_admin@localhost:5433/exams?sslmode=disable'
test "$(stat -c %a "$PGPASSFILE")" = 600
test "$(stat -c %a "$(dirname "$PGPASSFILE")")" = 700
grep -q 'private' "$PGPASSFILE"
for arg in "$@"; do case "$arg" in *private*) exit 12;; esac; done
printf 'PGDMPcompleted archive'
`)
	t.Setenv("EXAM_OWNER_PASSWORD", "must-not-reach-child")
	t.Setenv("KEYCLOAK_DB_PASSWORD", "must-not-reach-child")
	service := New("postgres://exam_admin:private@localhost:5433/exams?sslmode=disable")
	service.pgDumpPath = pgDump
	archive, err := service.Create(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	directory := archive.directory
	stat, err := archive.Stat()
	if err != nil || stat.Mode().Perm() != 0600 {
		t.Fatalf("unprotected archive: %v %v", stat, err)
	}
	if _, err := os.Stat(filepath.Join(directory, "pgpass")); !os.IsNotExist(err) {
		t.Fatal("credential file retained after dump")
	}
	body, err := io.ReadAll(archive)
	if err != nil || string(body) != "PGDMPcompleted archive" {
		t.Fatalf("incomplete archive: %q %v", body, err)
	}
	if _, err := service.Create(context.Background()); err != ErrBusy {
		t.Fatal("concurrent archive accepted")
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(directory); !os.IsNotExist(err) {
		t.Fatal("temporary archive retained")
	}
	next, err := service.Create(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	next.Close()
}

func TestFailedAndTimedOutDumpsReleaseTheirSlot(t *testing.T) {
	for _, program := range []string{"printf 'PGDMPpartial'; exit 1", "printf 'not an archive'", "exec sleep 10"} {
		pgDump := client(t, program)
		temporary := t.TempDir()
		t.Setenv("TMPDIR", temporary)
		service := New("postgres://exam_admin:private@localhost/exams?sslmode=disable")
		service.pgDumpPath = pgDump
		for range 2 {
			ctx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
			archive, err := service.Create(ctx)
			cancel()
			if err != ErrUnavailable || archive != nil {
				t.Fatalf("failed dump was delivered: %v %v", archive, err)
			}
			files, err := os.ReadDir(temporary)
			if err != nil || len(files) != 0 {
				t.Fatal("failed dump retained temporary files")
			}
		}
	}
}

func TestArchiveOutputLimitStopsTheWriter(t *testing.T) {
	var output bytes.Buffer
	writer := boundedWriter{target: &output, remaining: 3}
	if _, err := writer.Write([]byte("ab")); err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Write([]byte("cd")); err != ErrUnavailable || strings.Contains(output.String(), "c") {
		t.Fatal("partial oversized write accepted")
	}
}

func TestResolvePgDumpRejectsRelativePath(t *testing.T) {
	service := New("postgres://exam_admin:private@localhost/exams?sslmode=disable")
	service.pgDumpPath = "pg_dump"
	if _, err := service.resolvePgDump(); err != ErrUnavailable {
		t.Fatalf("relative pg_dump path accepted: %v", err)
	}
}
