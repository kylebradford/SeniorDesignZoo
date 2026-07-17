import os
import shutil
import sqlite3
from pathlib import Path


APP_ROOT = Path(__file__).resolve().parents[1]
DATA_DIR = APP_ROOT / "data"
DB_PATH = DATA_DIR / "motion_app.sqlite3"


def get_connection():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(DB_PATH)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    return connection


def initialize_database():
    with get_connection() as connection:
        connection.executescript(
            """
            CREATE TABLE IF NOT EXISTS videos (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                path TEXT NOT NULL UNIQUE,
                name TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                analyzed_at TEXT,
                error TEXT,
                video_date TEXT,
                start_time TEXT,
                end_time TEXT,
                duration_seconds REAL DEFAULT 0,
                fps REAL DEFAULT 0,
                total_frames INTEGER DEFAULT 0,
                analysis_sample_interval REAL DEFAULT 0.5,
                analysis_threshold REAL DEFAULT 0.003,
                analysis_min_area INTEGER DEFAULT 80,
                processed_frames INTEGER DEFAULT 0,
                progress_percent REAL DEFAULT 0,
                progress_message TEXT DEFAULT '',
                motion_events INTEGER DEFAULT 0,
                motion_seconds REAL DEFAULT 0,
                avg_motion_score REAL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS motion_samples (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                video_id INTEGER NOT NULL,
                timestamp_sec REAL NOT NULL,
                absolute_time TEXT,
                score REAL NOT NULL,
                motion_area REAL NOT NULL,
                has_motion INTEGER NOT NULL,
                FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_motion_samples_video_time
            ON motion_samples(video_id, timestamp_sec);

            CREATE TABLE IF NOT EXISTS video_artifacts (
                video_id INTEGER PRIMARY KEY,
                still_frame_image TEXT,
                heatmap_image TEXT,
                width INTEGER DEFAULT 0,
                height INTEGER DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE
            );
            """
        )
        ensure_video_columns(connection)
        clear_session_data(connection)


def ensure_video_columns(connection):
    existing_columns = {
        row["name"]
        for row in connection.execute("PRAGMA table_info(videos)").fetchall()
    }
    migrations = {
        "video_date": "ALTER TABLE videos ADD COLUMN video_date TEXT",
        "start_time": "ALTER TABLE videos ADD COLUMN start_time TEXT",
        "end_time": "ALTER TABLE videos ADD COLUMN end_time TEXT",
        "analysis_sample_interval": "ALTER TABLE videos ADD COLUMN analysis_sample_interval REAL DEFAULT 0.5",
        "analysis_threshold": "ALTER TABLE videos ADD COLUMN analysis_threshold REAL DEFAULT 0.003",
        "analysis_min_area": "ALTER TABLE videos ADD COLUMN analysis_min_area INTEGER DEFAULT 80",
        "processed_frames": "ALTER TABLE videos ADD COLUMN processed_frames INTEGER DEFAULT 0",
        "progress_percent": "ALTER TABLE videos ADD COLUMN progress_percent REAL DEFAULT 0",
        "progress_message": "ALTER TABLE videos ADD COLUMN progress_message TEXT DEFAULT ''",
    }

    for column, statement in migrations.items():
        if column not in existing_columns:
            connection.execute(statement)

    connection.execute(
        """
        UPDATE videos
        SET video_date = substr(start_time, 1, 10)
        WHERE video_date IS NULL
          AND start_time IS NOT NULL
        """
    )

    existing_sample_columns = {
        row["name"]
        for row in connection.execute("PRAGMA table_info(motion_samples)").fetchall()
    }
    if "absolute_time" not in existing_sample_columns:
        connection.execute("ALTER TABLE motion_samples ADD COLUMN absolute_time TEXT")


def clear_generated_files():
    if not DATA_DIR.exists():
        return

    for item in DATA_DIR.iterdir():
        if item.name.startswith(DB_PATH.name):
            continue
        if item.is_dir():
            shutil.rmtree(item, ignore_errors=True)
        else:
            item.unlink(missing_ok=True)


def clear_session_data(connection=None):
    owns_connection = connection is None
    if owns_connection:
        connection = get_connection()

    try:
        connection.execute("DELETE FROM motion_samples")
        connection.execute("DELETE FROM video_artifacts")
        connection.execute("DELETE FROM videos")
        connection.execute("DELETE FROM sqlite_sequence WHERE name IN ('videos', 'motion_samples')")
        connection.commit()
        clear_generated_files()
    finally:
        if owns_connection:
            connection.close()


def row_to_dict(row):
    return dict(row) if row else None


def normalize_path(value):
    return os.path.normpath(os.path.abspath(os.path.expanduser(value)))
