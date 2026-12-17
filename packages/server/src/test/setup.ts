import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

// Route every test file's db.ts / env.ts import at throwaway locations instead of
// this worktree's real data/friday.db, data/chats, projects/ and memory/, so tests
// never touch this machine's actual instance state.
process.env.FRIDAY_DB_FILE = ':memory:';
process.env.FRIDAY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-test-'));
process.env.FRIDAY_PROJECTS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-test-projects-'));
process.env.FRIDAY_MEMORY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-test-memory-'));

// planLimits.ts reads the claude CLI's credentials file. Point it at an empty dir so
// tests never read this machine's real login, and never call Anthropic with it.
process.env.CLAUDE_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-test-claude-'));
