"""Exercise the read-only desktop task catalog with isolated SQLite fixtures."""
import hashlib
import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest


CATALOG = Path(__file__).resolve().parent.parent / 'bridge' / 'catalog.mjs'


class CatalogTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def database(self, filename, rows):
        path = self.root / filename
        connection = sqlite3.connect(path)
        try:
            connection.execute('''CREATE TABLE threads (
                id TEXT PRIMARY KEY, name TEXT, title TEXT, cwd TEXT,
                updated_at INTEGER, recency_at INTEGER, archived INTEGER,
                agent_path TEXT, originator TEXT, thread_source TEXT)''')
            for overrides in rows:
                row = {'id': 'synthetic-task', 'name': '', 'title': 'Synthetic title',
                       'cwd': '/synthetic', 'updated_at': 1, 'recency_at': None,
                       'archived': 0, 'agent_path': None,
                       'originator': 'Codex Desktop', 'thread_source': 'user'}
                row.update(overrides)
                connection.execute('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                                   tuple(row[key] for key in ('id', 'name', 'title', 'cwd',
                                         'updated_at', 'recency_at', 'archived', 'agent_path',
                                         'originator', 'thread_source')))
            connection.commit()
        finally:
            connection.close()
        return path

    def list_tasks(self):
        result = subprocess.run(['node', str(CATALOG), str(self.root)],
                                capture_output=True, text=True, timeout=5, check=True)
        return json.loads(result.stdout)

    def test_desktop_tasks_created_in_app_or_by_task_tool_are_selectable(self):
        self.database('state_1.sqlite', [
            {'id': 'synthetic-user-task', 'updated_at': 2},
            {'id': 'synthetic-created-task', 'thread_source': 'agent_created_thread',
             'name': 'Named desktop task', 'updated_at': 1, 'recency_at': 3},
        ])
        self.assertEqual(self.list_tasks(), [
            {'id': 'synthetic-created-task', 'title': 'Named desktop task',
             'cwd': '/synthetic', 'updated_at': 1},
            {'id': 'synthetic-user-task', 'title': 'Synthetic title',
             'cwd': '/synthetic', 'updated_at': 2},
        ])

    def test_new_source_does_not_admit_archived_tasks_subagents_or_other_origins(self):
        rows = [{'id': 'synthetic-allowed', 'thread_source': 'agent_created_thread'}]
        for source in ('user', 'agent_created_thread'):
            rows.extend([
                {'id': f'synthetic-archived-{source}', 'thread_source': source, 'archived': 1},
                {'id': f'synthetic-subagent-{source}', 'thread_source': source,
                 'agent_path': '/root/synthetic-helper'},
                {'id': f'synthetic-other-origin-{source}', 'thread_source': source,
                 'originator': 'Codex CLI'},
            ])
        rows.append({'id': 'synthetic-other-source', 'thread_source': 'unknown-source'})
        self.database('state_1.sqlite', rows)
        self.assertEqual([row['id'] for row in self.list_tasks()], ['synthetic-allowed'])

    def test_listing_reads_latest_numeric_index_without_modifying_databases(self):
        old = self.database('state_2.sqlite', [{'id': 'synthetic-old-index'}])
        current = self.database('state_10.sqlite', [
            {'id': 'synthetic-current-index', 'thread_source': 'agent_created_thread'},
        ])
        before = {path.name: hashlib.sha256(path.read_bytes()).hexdigest() for path in (old, current)}
        self.assertEqual([row['id'] for row in self.list_tasks()], ['synthetic-current-index'])
        after = {path.name: hashlib.sha256(path.read_bytes()).hexdigest() for path in self.root.iterdir()}
        self.assertEqual(after, before)

    def test_missing_index_does_not_create_a_database_or_expose_private_paths(self):
        result = subprocess.run(['node', str(CATALOG), str(self.root)],
                                capture_output=True, text=True, timeout=5)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn(str(self.root), result.stderr)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_unexpected_schema_never_falls_back_to_an_old_index(self):
        self.database('state_2.sqlite', [{'id': 'synthetic-stale-task'}])
        path = self.root / 'state_10.sqlite'
        connection = sqlite3.connect(path)
        connection.execute('CREATE TABLE unrelated (id TEXT)')
        connection.close()
        result = subprocess.run(['node', str(CATALOG), str(self.root)],
                                capture_output=True, text=True, timeout=5)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn('synthetic-stale-task', result.stdout)
        self.assertNotIn(str(self.root), result.stderr)

    def test_locked_index_fails_cleanly_without_waiting_for_a_background_process(self):
        path = self.database('state_1.sqlite', [{'id': 'synthetic-task'}])
        connection = sqlite3.connect(path)
        try:
            connection.execute('BEGIN EXCLUSIVE')
            result = subprocess.run(['node', str(CATALOG), str(self.root)],
                                    capture_output=True, text=True, timeout=3)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, '')
            self.assertNotIn(str(self.root), result.stderr)
        finally:
            connection.rollback()
            connection.close()
        self.assertEqual([row['id'] for row in self.list_tasks()], ['synthetic-task'])


if __name__ == '__main__':
    unittest.main()
