import base64
import time
from dataclasses import dataclass

import cv2
import numpy as np


@dataclass
class MotionSummary:
    sample_interval: float
    duration_seconds: float
    fps: float
    total_frames: int
    motion_events: int
    motion_seconds: float
    avg_motion_score: float
    samples: list[dict]
    still_frame_image: str | None
    heatmap_image: str | None
    heatmap_width: int
    heatmap_height: int


def encode_image_data_url(image, extension=".jpg", quality=85):
    params = []
    mime_type = "image/jpeg"
    if extension == ".jpg":
        params = [cv2.IMWRITE_JPEG_QUALITY, quality]
    elif extension == ".png":
        mime_type = "image/png"

    ok, buffer = cv2.imencode(extension, image, params)
    if not ok:
        return None

    encoded = base64.b64encode(buffer).decode("ascii")
    return f"data:{mime_type};base64,{encoded}"


def build_heatmap_artifacts(still_frame, heat_accumulator):
    if still_frame is None:
        return None, None, 0, 0

    height, width = still_frame.shape[:2]
    still_frame_image = encode_image_data_url(still_frame)

    if heat_accumulator is None or float(heat_accumulator.max()) <= 0:
        return still_frame_image, encode_image_data_url(still_frame), width, height

    normalized = cv2.normalize(heat_accumulator, None, 0, 255, cv2.NORM_MINMAX)
    normalized = normalized.astype(np.uint8)
    normalized = cv2.GaussianBlur(normalized, (0, 0), 6)
    heat_color = cv2.applyColorMap(normalized, cv2.COLORMAP_JET)
    alpha = np.clip(normalized.astype(np.float32) / 255.0, 0.0, 1.0) * 0.72
    alpha = alpha[:, :, np.newaxis]
    overlay = (still_frame.astype(np.float32) * (1 - alpha)) + (heat_color.astype(np.float32) * alpha)
    overlay = np.clip(overlay, 0, 255).astype(np.uint8)

    return still_frame_image, encode_image_data_url(overlay), width, height


def read_video_metadata(path):
    capture = cv2.VideoCapture(path)
    if not capture.isOpened():
        raise ValueError("Unable to open video file.")

    try:
        fps = capture.get(cv2.CAP_PROP_FPS) or 0
        total_frames = int(capture.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        duration_seconds = total_frames / fps if fps > 0 else 0
        return {
            "duration_seconds": round(duration_seconds, 3),
            "fps": round(fps, 3),
            "total_frames": total_frames,
        }
    finally:
        capture.release()


def motion_boxes(frame, previous_gray, threshold=0.003, min_area=80):
    resized = cv2.resize(frame, (480, 270), interpolation=cv2.INTER_AREA)
    gray = cv2.cvtColor(resized, cv2.COLOR_BGR2GRAY)
    gray = cv2.GaussianBlur(gray, (21, 21), 0)

    if previous_gray is None:
        return gray, []

    diff = cv2.absdiff(previous_gray, gray)
    _, thresh = cv2.threshold(diff, 25, 255, cv2.THRESH_BINARY)
    thresh = cv2.dilate(thresh, None, iterations=2)
    changed_pixels = cv2.countNonZero(thresh)
    total_pixels = thresh.shape[0] * thresh.shape[1]
    score = changed_pixels / total_pixels if total_pixels else 0
    contours, _ = cv2.findContours(thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    motion_area = sum(cv2.contourArea(contour) for contour in contours)

    if score < threshold or motion_area < min_area:
        return gray, []

    frame_height, frame_width = frame.shape[:2]
    scale_x = frame_width / 480
    scale_y = frame_height / 270
    boxes = []
    for contour in contours:
        if cv2.contourArea(contour) < min_area:
            continue
        x, y, width, height = cv2.boundingRect(contour)
        boxes.append(
            (
                int(x * scale_x),
                int(y * scale_y),
                int(width * scale_x),
                int(height * scale_y),
            )
        )

    return gray, boxes


def iter_motion_overlay_frames(path, threshold=0.003, min_area=80):
    capture = cv2.VideoCapture(path)
    if not capture.isOpened():
        raise ValueError("Unable to open video file.")

    fps = capture.get(cv2.CAP_PROP_FPS) or 24
    frame_delay = 1 / fps if fps > 0 else 1 / 24
    previous_gray = None

    try:
        while True:
            started_at = time.monotonic()
            ok, frame = capture.read()
            if not ok:
                break

            previous_gray, boxes = motion_boxes(
                frame,
                previous_gray,
                threshold=threshold,
                min_area=min_area,
            )
            annotated = frame.copy()
            for x, y, width, height in boxes:
                cv2.rectangle(annotated, (x, y), (x + width, y + height), (0, 255, 0), 2)
                cv2.putText(
                    annotated,
                    "motion",
                    (x, max(18, y - 6)),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.55,
                    (0, 255, 0),
                    2,
                    cv2.LINE_AA,
                )

            ok, buffer = cv2.imencode(".jpg", annotated, [cv2.IMWRITE_JPEG_QUALITY, 82])
            if ok:
                yield buffer.tobytes()

            elapsed = time.monotonic() - started_at
            if elapsed < frame_delay:
                time.sleep(frame_delay - elapsed)
    finally:
        capture.release()


def motion_overlay_frame(path, timestamp_seconds, threshold=0.003, min_area=80):
    """Return one annotated JPEG frame for a seekable preview position."""
    capture = cv2.VideoCapture(path)
    if not capture.isOpened():
        raise ValueError("Unable to open video file.")

    try:
        fps = capture.get(cv2.CAP_PROP_FPS) or 24
        frame_index = max(0, int(round(float(timestamp_seconds) * fps)))
        previous_index = max(0, frame_index - 1)

        capture.set(cv2.CAP_PROP_POS_FRAMES, previous_index)
        ok, previous_frame = capture.read()
        if not ok:
            raise ValueError("Unable to read video frame.")

        if frame_index == previous_index:
            frame = previous_frame
            previous_gray = None
        else:
            ok, frame = capture.read()
            if not ok:
                raise ValueError("Unable to read video frame.")
            previous_gray, _ = motion_boxes(
                previous_frame,
                None,
                threshold=threshold,
                min_area=min_area,
            )

        _, boxes = motion_boxes(
            frame,
            previous_gray,
            threshold=threshold,
            min_area=min_area,
        )
        annotated = frame.copy()
        for x, y, width, height in boxes:
            cv2.rectangle(annotated, (x, y), (x + width, y + height), (0, 255, 0), 2)
            cv2.putText(
                annotated,
                "motion",
                (x, max(18, y - 6)),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.55,
                (0, 255, 0),
                2,
                cv2.LINE_AA,
            )

        ok, buffer = cv2.imencode(".jpg", annotated, [cv2.IMWRITE_JPEG_QUALITY, 82])
        if not ok:
            raise ValueError("Unable to encode video frame.")
        return buffer.tobytes()
    finally:
        capture.release()


def build_range_heatmap(segments, sample_interval=0.5):
    still_frame = None
    heat_accumulator = None

    for segment in segments:
        capture = cv2.VideoCapture(segment["path"])
        if not capture.isOpened():
            continue

        try:
            fps = capture.get(cv2.CAP_PROP_FPS) or 0
            if fps <= 0:
                continue

            start_frame = max(0, int(segment["start_offset"] * fps))
            end_frame = max(start_frame, int(segment["end_offset"] * fps))
            frame_step = max(1, int(round(fps * sample_interval)))
            capture.set(cv2.CAP_PROP_POS_FRAMES, start_frame)

            previous_gray = None
            frame_index = start_frame
            while frame_index <= end_frame:
                ok, frame = capture.read()
                if not ok:
                    break

                if (frame_index - start_frame) % frame_step != 0:
                    frame_index += 1
                    continue

                resized = cv2.resize(frame, (480, 270), interpolation=cv2.INTER_AREA)
                if still_frame is None:
                    still_frame = resized.copy()
                    heat_accumulator = np.zeros(resized.shape[:2], dtype=np.float32)

                gray = cv2.cvtColor(resized, cv2.COLOR_BGR2GRAY)
                gray = cv2.GaussianBlur(gray, (21, 21), 0)

                if previous_gray is not None and heat_accumulator is not None:
                    diff = cv2.absdiff(previous_gray, gray)
                    _, thresh = cv2.threshold(diff, 25, 255, cv2.THRESH_BINARY)
                    thresh = cv2.dilate(thresh, None, iterations=2)
                    if cv2.countNonZero(thresh) > 0:
                        heat_accumulator += thresh.astype(np.float32) / 255.0

                previous_gray = gray
                frame_index += 1
        finally:
            capture.release()

    still_frame_image, heatmap_image, width, height = build_heatmap_artifacts(still_frame, heat_accumulator)
    return {
        "still_frame_image": still_frame_image,
        "heatmap_image": heatmap_image,
        "width": width,
        "height": height,
    }


def analyze_video(path, sample_interval=0.5, threshold=0.003, min_area=80, progress_callback=None):
    capture = cv2.VideoCapture(path)
    if not capture.isOpened():
        raise ValueError("Unable to open video file.")

    fps = capture.get(cv2.CAP_PROP_FPS) or 0
    total_frames = int(capture.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    duration_seconds = total_frames / fps if fps > 0 else 0
    frame_step = max(1, int(round((fps or 24) * sample_interval)))

    previous_gray = None
    samples = []
    frame_index = 0
    last_progress_percent = -1
    still_frame = None
    heat_accumulator = None

    try:
        while True:
            ok, frame = capture.read()
            if not ok:
                break

            current_percent = int((frame_index / total_frames) * 100) if total_frames > 0 else 0
            if progress_callback and current_percent != last_progress_percent:
                progress_callback(
                    processed_frames=frame_index,
                    total_frames=total_frames,
                    progress_percent=min(99, current_percent),
                )
                last_progress_percent = current_percent

            timestamp_sec = frame_index / fps if fps > 0 else len(samples) * sample_interval

            if frame_index % frame_step != 0:
                frame_index += 1
                continue

            resized = cv2.resize(frame, (480, 270), interpolation=cv2.INTER_AREA)
            if still_frame is None:
                still_frame = resized.copy()
                heat_accumulator = np.zeros(resized.shape[:2], dtype=np.float32)

            gray = cv2.cvtColor(resized, cv2.COLOR_BGR2GRAY)
            gray = cv2.GaussianBlur(gray, (21, 21), 0)

            score = 0.0
            motion_area = 0.0
            has_motion = False

            if previous_gray is not None:
                diff = cv2.absdiff(previous_gray, gray)
                _, thresh = cv2.threshold(diff, 25, 255, cv2.THRESH_BINARY)
                thresh = cv2.dilate(thresh, None, iterations=2)
                changed_pixels = cv2.countNonZero(thresh)
                total_pixels = thresh.shape[0] * thresh.shape[1]
                score = changed_pixels / total_pixels
                if heat_accumulator is not None and changed_pixels > 0:
                    heat_accumulator += thresh.astype(np.float32) / 255.0

                contours, _ = cv2.findContours(thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
                motion_area = sum(cv2.contourArea(contour) for contour in contours)
                has_motion = score >= threshold and motion_area >= min_area

            samples.append(
                {
                    "timestamp_sec": round(timestamp_sec, 3),
                    "score": round(score, 6),
                    "motion_area": round(motion_area, 3),
                    "has_motion": 1 if has_motion else 0,
                }
            )

            previous_gray = gray
            frame_index += 1
    finally:
        capture.release()

    if progress_callback:
        progress_callback(
            processed_frames=total_frames or frame_index,
            total_frames=total_frames,
            progress_percent=100,
        )

    motion_events = sum(sample["has_motion"] for sample in samples)
    motion_seconds = motion_events * sample_interval
    avg_motion_score = float(np.mean([sample["score"] for sample in samples])) if samples else 0.0
    still_frame_image, heatmap_image, heatmap_width, heatmap_height = build_heatmap_artifacts(
        still_frame,
        heat_accumulator,
    )

    return MotionSummary(
        sample_interval=sample_interval,
        duration_seconds=round(duration_seconds, 3),
        fps=round(fps, 3),
        total_frames=total_frames,
        motion_events=motion_events,
        motion_seconds=round(motion_seconds, 3),
        avg_motion_score=round(avg_motion_score, 6),
        samples=samples,
        still_frame_image=still_frame_image,
        heatmap_image=heatmap_image,
        heatmap_width=heatmap_width,
        heatmap_height=heatmap_height,
    )
