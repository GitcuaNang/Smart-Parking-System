# -*- coding: utf-8 -*-
"""Smart Parking ANPR với hai camera và hai mô hình YOLO.

Đặt license_plate_detector.pt và Letters_detection.pt cùng thư mục với tệp Python.
Cài đặt: py -3.12 -m pip install ultralytics==8.4.60 opencv-python openpyxl
Camera: py -3.12 smartparking_anpr_optimized.py
Ảnh thử: py -3.12 smartparking_anpr_optimized.py --image bien_so.jpg
Có thể thử bộ dò thứ hai qua --plate-model LP_best.pt.
Khi có firebase_service.py, chương trình tiếp tục đồng bộ lượt xe như bản gốc.
"""
from __future__ import annotations

import argparse
import os
import re
import sys
import time
import logging
import threading
import tempfile
from collections import deque
from queue import SimpleQueue
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Optional

import cv2
import numpy as np
from ultralytics import YOLO
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font, PatternFill, Alignment
logging.getLogger("ultralytics").setLevel(logging.ERROR)
try:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

try:
    import torch
    try:
        torch.set_num_threads(max(1, min(4, (os.cpu_count() or 4) // 2)))
        torch.set_num_interop_threads(1)
    except Exception:
        pass
    CUDA_AVAILABLE = bool(torch.cuda.is_available())
except Exception:
    torch = None
    CUDA_AVAILABLE = False

try:
    cv2.setNumThreads(1)
except Exception:
    pass

# ------------------------------ CONFIG ------------------------------
SCRIPT_DIR = Path(__file__).resolve().parent
LEGACY_DIR = Path(r"D:\SmartParking")
ROOT = Path(os.environ["SMARTPARKING_DIR"]) if "SMARTPARKING_DIR" in os.environ else (
    LEGACY_DIR if os.name == "nt" and LEGACY_DIR.is_dir() else SCRIPT_DIR
)
EXCEL_PATH = ROOT / "smartparking.xlsx"

CAMERAS = {
    "CONG VAO": int(os.getenv("ANPR_CAM_IN", "0")),
    "CONG RA": int(os.getenv("ANPR_CAM_OUT", "2")),
}
CAM_WIDTH = int(os.getenv("ANPR_CAM_WIDTH", "640"))
CAM_HEIGHT = int(os.getenv("ANPR_CAM_HEIGHT", "480"))
CAM_FPS = int(os.getenv("ANPR_CAM_FPS", "30"))
SHOW_WINDOW = os.getenv("ANPR_SHOW_WINDOW", "1").strip().lower() not in {"0", "false", "no", "off"}

PLATE_IMGSZ_IN = int(os.getenv("ANPR_PLATE_IMGSZ_IN", "320"))
PLATE_IMGSZ_OUT = int(os.getenv("ANPR_PLATE_IMGSZ_OUT", "320"))
CHAR_IMGSZ_IN = int(os.getenv("ANPR_CHAR_IMGSZ_IN", "320"))
CHAR_IMGSZ_OUT = int(os.getenv("ANPR_CHAR_IMGSZ_OUT", "320"))
PLATE_CONF_IN = float(os.getenv("ANPR_PLATE_CONF_IN", "0.30"))
PLATE_CONF_OUT = float(os.getenv("ANPR_PLATE_CONF_OUT", "0.24"))
CHAR_CONF_MIN = float(os.getenv("ANPR_CHAR_CONF", "0.25"))
CHAR_CONFIRM_MEAN = float(os.getenv("ANPR_CHAR_CONFIRM_MEAN", "0.56"))
CHAR_CONFIRM_MIN = float(os.getenv("ANPR_CHAR_CONFIRM_MIN", "0.28"))
FAST_MEAN_CONF = float(os.getenv("ANPR_FAST_MEAN_CONF", "0.86"))
FAST_MIN_CHAR_CONF = float(os.getenv("ANPR_FAST_MIN_CHAR_CONF", "0.62"))
FAST_PLATE_CONF = float(os.getenv("ANPR_FAST_PLATE_CONF", "0.70"))
VOTE_WINDOW_S = float(os.getenv("ANPR_VOTE_WINDOW", "1.2"))
MIN_VOTES = int(os.getenv("ANPR_MIN_VOTES", "2"))
MAX_EVENT_LATENCY_S = float(os.getenv("ANPR_MAX_EVENT_LATENCY", "1.8"))
DEDUP_S = float(os.getenv("ANPR_DEDUP_SECONDS", "3.0"))
FALLBACK_INTERVAL_S = float(os.getenv("ANPR_FALLBACK_INTERVAL", "0.75"))
MAX_PLATES_PER_FRAME = int(os.getenv("ANPR_MAX_PLATES_PER_FRAME", "1"))
DISPLAY_WIDTH = int(os.getenv("ANPR_DISPLAY_WIDTH", "640"))

EXCEL_HEADERS = ["Thời gian", "Biển số xe", "Trạng thái xe"]
stdout_lock = threading.Lock()
plate_model_lock = threading.Lock()
char_model_lock = threading.Lock()
stop_event = threading.Event()

def error(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def emit_result(plate: str, timestamp: datetime) -> None:
    """Only successful recognition lines go to stdout."""
    with stdout_lock:
        print(f"{timestamp.strftime('%d/%m/%Y %H:%M:%S')} | {plate}", flush=True)


def normalize_plate(text: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", (text or "").upper())


def plate_to_display(rows: list[str]) -> Optional[str]:
    """Apply VN plate layouts only; never substitute guessed characters."""
    rows = [re.sub(r"[^A-Z0-9]", "", row.upper()) for row in rows if row]
    if len(rows) >= 2:
        # Two-line Vietnamese motorcycle format: top 99F1, bottom 7777/77777.
        top, bottom = rows[0], rows[1]
        if re.fullmatch(r"\d{2}[A-Z]\d", top) and re.fullmatch(r"\d{4,5}", bottom):
            return f"{top[:2]}-{top[2:]} {bottom}"
        if re.fullmatch(r"\d{2}[A-Z]{1,2}", top) and re.fullmatch(r"\d{4,5}", bottom):
            return f"{top}-{bottom}"
        return None

    compact = rows[0] if rows else ""
    match = re.fullmatch(r"(\d{2})([A-Z]{1,2})(\d{4,5})", compact)
    if match:
        return f"{match.group(1)}{match.group(2)}-{match.group(3)}"
    return None


def bbox_iou(a, b) -> float:
    ax1, ay1, ax2, ay2 = a
    bx1, by1, bx2, by2 = b
    ix1, iy1, ix2, iy2 = max(ax1, bx1), max(ay1, by1), min(ax2, bx2), min(ay2, by2)
    iw, ih = max(0, ix2 - ix1), max(0, iy2 - iy1)
    inter = iw * ih
    union = max(0, ax2 - ax1) * max(0, ay2 - ay1) + max(0, bx2 - bx1) * max(0, by2 - by1) - inter
    return inter / union if union > 0 else 0.0


GAMMA_LUTS = {
    gamma: np.asarray((np.arange(256) / 255.0) ** gamma * 255, dtype=np.uint8)
    for gamma in (0.68, 0.80)
}


def improve_crop_lighting(crop: np.ndarray) -> tuple[np.ndarray, dict]:
    """Lightweight, conditional recovery for dark/glary crops; no fake detail synthesis."""
    if crop is None or crop.size == 0:
        return crop, {"sharpness": 0.0, "mean": 0.0, "glare": 0.0}
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    mean, std = cv2.meanStdDev(gray)
    mean_luma, contrast = float(mean[0, 0]), float(std[0, 0])
    glare_ratio = float(np.count_nonzero(gray >= 245) / gray.size)
    _, laplacian_std = cv2.meanStdDev(cv2.Laplacian(gray, cv2.CV_16S))
    sharpness = float(laplacian_std[0, 0] ** 2)
    quality = {"sharpness": sharpness, "mean": mean_luma, "glare": glare_ratio, "contrast": contrast}
    # For ordinary crops, use the original image: excessive enhancement can hurt character models.
    if mean_luma >= 82 and contrast >= 28 and (glare_ratio < 0.035 or mean_luma >= 155):
        return crop, quality
    ycrcb = cv2.cvtColor(crop, cv2.COLOR_BGR2YCrCb)
    y = ycrcb[:, :, 0]
    if mean_luma < 82:
        gamma = 0.68 if mean_luma < 48 else 0.80
        y = cv2.LUT(y, GAMMA_LUTS[gamma])
    if glare_ratio >= 0.035:
        yf = y.astype(np.float32)
        mask = yf > 190
        yf[mask] = 190 + (yf[mask] - 190) * 0.45
        y = np.clip(yf, 0, 255).astype(np.uint8)
    if contrast < 34 or glare_ratio >= 0.035 or mean_luma < 82:
        y = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(y)
    ycrcb[:, :, 0] = y
    enhanced = cv2.cvtColor(ycrcb, cv2.COLOR_YCrCb2BGR)
    # Only mild sharpening on mildly soft images; severe blur is rejected later.
    if 10 < sharpness < 95:
        blur = cv2.GaussianBlur(enhanced, (0, 0), 0.7)
        enhanced = cv2.addWeighted(enhanced, 1.20, blur, -0.20, 0)
    return enhanced, quality


@dataclass
class PlateChar:
    text: str
    conf: float
    x1: float
    y1: float
    x2: float
    y2: float

    @property
    def cx(self): return (self.x1 + self.x2) / 2.0

    @property
    def cy(self): return (self.y1 + self.y2) / 2.0

    @property
    def height(self): return max(1.0, self.y2 - self.y1)


def de_duplicate_characters(chars: list[PlateChar]) -> list[PlateChar]:
    """Class-agnostic duplicate suppression helps remove overlapping 1/7 alternatives."""
    kept: list[PlateChar] = []
    for char in sorted(chars, key=lambda c: c.conf, reverse=True):
        box = (char.x1, char.y1, char.x2, char.y2)
        if any(bbox_iou(box, (k.x1, k.y1, k.x2, k.y2)) >= 0.58 for k in kept):
            continue
        kept.append(char)
    return kept


def split_character_rows(chars: list[PlateChar], crop_shape) -> list[list[PlateChar]]:
    """Dùng các giả thuyết độ nghiêng nhỏ để tìm hai hàng ký tự tách biệt."""
    height, width = crop_shape[:2]
    one_row = [sorted(chars, key=lambda char: char.cx)]
    if not 7 <= len(chars) <= 9 or width / height >= 2.75:
        return one_row

    median_height = float(np.median([char.height for char in chars]))
    min_gap = max(0.60 * median_height, 0.10 * height)
    best_gap = min_gap
    best_rows = one_row
    for slope in (0.0, -0.12, 0.12, -0.24, 0.24):
        ordered = sorted(chars, key=lambda char: char.cy - slope * char.cx)
        centers = [char.cy - slope * char.cx for char in ordered]
        for split in (3, 4):
            if not 4 <= len(ordered) - split <= 5:
                continue
            gap = centers[split] - centers[split - 1]
            upper_spread = centers[split - 1] - centers[0]
            lower_spread = centers[-1] - centers[split]
            if gap <= best_gap or max(upper_spread, lower_spread) > gap:
                continue
            best_gap = gap
            best_rows = [
                sorted(ordered[:split], key=lambda char: char.cx),
                sorted(ordered[split:], key=lambda char: char.cx),
            ]
    return best_rows


def box_array(result) -> np.ndarray:
    """Chuyển toàn bộ tensor box sang CPU một lần cho mỗi ảnh."""
    if result.boxes is None or not len(result.boxes):
        return np.empty((0, 6), dtype=np.float32)
    return result.boxes.data.detach().cpu().numpy()


def decode_character_boxes(result, crop: np.ndarray, names) -> Optional[dict]:
    crop_h, crop_w = crop.shape[:2]
    chars = []
    for detection in box_array(result):
        x1, y1, x2, y2 = detection[:4]
        conf, cls_id = detection[-2:]
        char = names.get(int(cls_id))
        if conf < CHAR_CONF_MIN or char is None:
            continue
        x1, y1 = max(0.0, x1), max(0.0, y1)
        x2, y2 = min(float(crop_w), x2), min(float(crop_h), y2)
        if x2 - x1 >= 2 and y2 - y1 >= 4:
            chars.append(PlateChar(char, float(conf), x1, y1, x2, y2))
    chars = de_duplicate_characters(chars)
    if not 7 <= len(chars) <= 9:
        return None

    rows = split_character_rows(chars, crop.shape)
    texts = ["".join(char.text for char in row) for row in rows]
    plate = plate_to_display(texts)
    if plate is None:
        return None

    confidences = [char.conf for char in chars]
    return {
        "plate": plate,
        "mean_char_conf": sum(confidences) / len(confidences),
        "min_char_conf": min(confidences),
        "chars": chars,
    }


# ------------------------------ MODELS ------------------------------
def resolve_model_path(override: str | None, filenames: tuple[str, ...]) -> Path:
    if override:
        path = Path(override).expanduser()
        if path.is_file():
            return path
        raise SystemExit(f"Không tìm thấy model: {path}")
    for filename in filenames:
        for folder in dict.fromkeys((ROOT, SCRIPT_DIR)):
            for path in (folder / filename, folder / "models" / filename):
                if path.is_file():
                    return path
    raise SystemExit(f"Không tìm thấy model {filenames[0]} trong {ROOT} hoặc {SCRIPT_DIR}.")


def load_models(plate_override: str | None):
    plate_path = resolve_model_path(
        plate_override or os.getenv("ANPR_PLATE_MODEL"),
        ("license_plate_detector.pt", "LP_best.pt"),
    )
    char_path = resolve_model_path(
        os.getenv("ANPR_CHAR_MODEL"),
        ("Letters_detection.pt", "final_char_yolo.pt"),
    )
    try:
        plate_model = YOLO(str(plate_path))
        char_model = YOLO(str(char_path))
        plate_names = plate_model.names
        # Bộ dò cũ có hai nhãn số. Bộ dò có nhãn mô tả chỉ dùng các lớp biển số.
        plate_classes = [
            key for key, value in plate_names.items()
            if re.sub(r"[^a-z]", "", str(value).lower()) in {
                "licenseplate", "licenceplate", "numberplate", "plate", "bienso",
            }
        ]
        if not plate_classes and plate_path.name.lower() == "license_plate_detector.pt":
            if set(map(str, plate_names.values())) == {"0", "1"}:
                plate_classes = list(plate_names)
        if not plate_classes:
            raise ValueError(f"{plate_path.name} không có lớp biển số được hỗ trợ.")
        char_names = {key: str(value).upper().strip() for key, value in char_model.names.items()}
        if not char_names or any(re.fullmatch(r"[A-Z0-9]", value) is None
                                 for value in char_names.values()):
            raise ValueError(f"{char_path.name} phải có các nhãn ký tự 0–9 hoặc A–Z.")
    except Exception as exc:
        raise SystemExit(f"Lỗi nạp mô hình YOLO: {exc}") from exc
    error(f"[YOLO] Biển số: {plate_path.name} | Ký tự: {char_path.name}")
    return plate_model, plate_classes, char_model, char_names


def model_predict(model, lock, source, imgsz, conf, max_det, classes=None):
    kwargs = dict(source=source, imgsz=imgsz, conf=conf, iou=0.45,
                  max_det=max_det, verbose=False, agnostic_nms=True, classes=classes)
    if CUDA_AVAILABLE:
        kwargs["device"] = 0
        kwargs["half"] = True
    else:
        kwargs["device"] = "cpu"
    with lock:
        return model.predict(**kwargs)[0]


def find_plate_regions(frame: np.ndarray, gate: str, models, fallback: bool = False):
    plate_model, plate_classes, _, _ = models
    imgsz = PLATE_IMGSZ_OUT if gate == "CONG RA" else PLATE_IMGSZ_IN
    conf = PLATE_CONF_OUT if gate == "CONG RA" else PLATE_CONF_IN
    frame_in = frame
    if fallback:
        frame_in, _ = improve_crop_lighting(frame)
        if frame_in is frame and imgsz >= 640:
            return []
        imgsz = max(640, imgsz)
    result = model_predict(plate_model, plate_model_lock, frame_in, imgsz, conf,
                           max(3, MAX_PLATES_PER_FRAME), classes=plate_classes)
    height, width = frame.shape[:2]
    regions = []
    for detection in sorted(box_array(result), key=lambda box: box[-2], reverse=True):
        x1, y1, x2, y2 = map(int, detection[:4])
        x1, y1 = max(0, x1), max(0, y1)
        x2, y2 = min(width, x2), min(height, y2)
        if x2 - x1 < 24 or y2 - y1 < 12:
            continue
        pad_x = max(3, int((x2 - x1) * 0.06))
        pad_y = max(3, int((y2 - y1) * 0.10))
        crop_x, crop_y = max(0, x1 - pad_x), max(0, y1 - pad_y)
        crop = frame[crop_y:min(height, y2 + pad_y), crop_x:min(width, x2 + pad_x)]
        regions.append((crop, (x1, y1, x2, y2), float(detection[-2]), (crop_x, crop_y)))
        if len(regions) >= MAX_PLATES_PER_FRAME:
            break
    return regions


def recognize_plate_crop(crop: np.ndarray, gate: str, models, allow_enhancement: bool):
    _, _, char_model, char_names = models
    char_imgsz = CHAR_IMGSZ_OUT if gate == "CONG RA" else CHAR_IMGSZ_IN
    result = model_predict(char_model, char_model_lock, crop, char_imgsz, CHAR_CONF_MIN, 16)
    decoded = decode_character_boxes(result, crop, char_names)
    if (decoded and decoded["mean_char_conf"] >= CHAR_CONFIRM_MEAN
            and decoded["min_char_conf"] >= CHAR_CONFIRM_MIN):
        return decoded

    if not allow_enhancement:
        return None
    enhanced, quality = improve_crop_lighting(crop)
    retry_size = max(416, char_imgsz)
    if quality["sharpness"] < 4.0 or (enhanced is crop and retry_size == char_imgsz):
        return None
    result = model_predict(char_model, char_model_lock, enhanced, retry_size, CHAR_CONF_MIN, 16)
    decoded = decode_character_boxes(result, enhanced, char_names)
    if (decoded and decoded["mean_char_conf"] >= CHAR_CONFIRM_MEAN
            and decoded["min_char_conf"] >= CHAR_CONFIRM_MIN):
        return decoded
    return None


# ------------------------------ EXCEL STATE ------------------------------
def ensure_excel():
    if EXCEL_PATH.exists():
        try:
            wb = load_workbook(EXCEL_PATH)
            ws = wb["Nhat ky"] if "Nhat ky" in wb.sheetnames else wb.active
            ws.title = "Nhat ky"
            if ws.max_row == 1 and all(ws.cell(1, c).value is None for c in range(1, 4)):
                ws.append(EXCEL_HEADERS)
            else:
                current = [ws.cell(1, i).value for i in range(1, 4)]
                if current != EXCEL_HEADERS:
                    wb.close()
                    raise ValueError("Header smartparking.xlsx phải là Thời gian | Biển số xe | Trạng thái xe")
            ws.freeze_panes = "A2"
            ws.auto_filter.ref = f"A1:C{max(1, ws.max_row)}"
            for col, width in zip("ABC", [22, 24, 20]):
                ws.column_dimensions[col].width = width
            for cell in ws[1]:
                cell.font = Font(bold=True, color="FFFFFF")
                cell.fill = PatternFill("solid", fgColor="1F4E78")
                cell.alignment = Alignment(horizontal="center")
            wb.save(EXCEL_PATH)
            wb.close()
            return
        except PermissionError as exc:
            raise SystemExit(f"Hãy đóng smartparking.xlsx trong Excel rồi chạy lại: {EXCEL_PATH}") from exc
    wb = Workbook()
    ws = wb.active
    ws.title = "Nhat ky"
    ws.append(EXCEL_HEADERS)
    for cell in ws[1]:
        cell.font = Font(bold=True, color="FFFFFF")
        cell.fill = PatternFill("solid", fgColor="1F4E78")
        cell.alignment = Alignment(horizontal="center")
    ws.freeze_panes = "A2"
    for col, width in zip("ABC", [22, 24, 20]):
        ws.column_dimensions[col].width = width
    wb.save(EXCEL_PATH)
    wb.close()


def load_active_plates() -> dict[str, str]:
    active = {}
    if not EXCEL_PATH.exists():
        return active
    wb = load_workbook(EXCEL_PATH, read_only=True, data_only=True)
    try:
        ws = wb["Nhat ky"] if "Nhat ky" in wb.sheetnames else wb.active
        for plate, status in ws.iter_rows(min_row=2, min_col=2, max_col=3, values_only=True):
            if not plate or not status:
                continue
            key = normalize_plate(str(plate))
            if str(status).upper().strip() == "VÀO":
                active[key] = str(plate)
            elif str(status).upper().strip() == "RA":
                active.pop(key, None)
    finally:
        wb.close()
    return active


def excel_transition(gate: str, plate: str, timestamp: datetime, active: dict[str, str]):
    key = normalize_plate(plate)
    is_entry = gate == "CONG VAO"
    if is_entry == (key in active):
        return None
    status = "VÀO" if is_entry else "RA"
    plate = plate if is_entry else active[key]
    with tempfile.NamedTemporaryFile(dir=EXCEL_PATH.parent, suffix=".xlsx", delete=False) as tmp:
        temporary_path = Path(tmp.name)
    try:
        wb = load_workbook(EXCEL_PATH)
        try:
            ws = wb["Nhat ky"] if "Nhat ky" in wb.sheetnames else wb.active
            ws.append([timestamp.strftime("%Y-%m-%d %H:%M:%S"), plate, status])
            ws.auto_filter.ref = f"A1:C{ws.max_row}"
            wb.save(temporary_path)
        finally:
            wb.close()
        temporary_path.replace(EXCEL_PATH)
    finally:
        temporary_path.unlink(missing_ok=True)

    if is_entry:
        active[key] = plate
    else:
        del active[key]
    return plate, status


def write_events(events: SimpleQueue, active: dict[str, str], upload):
    while (event := events.get()) is not None:
        gate, plate, timestamp = event
        try:
            saved = excel_transition(gate, plate, timestamp, active)
        except Exception as exc:
            error(f"[EXCEL ERROR] {gate}: {exc}")
            continue
        if saved is not None and upload is not None:
            plate, status = saved
            try:
                upload(plate=plate, gate=gate.replace(" ", "_"), status=status)
            except Exception as exc:
                error(f"[FIREBASE ERROR] {gate}: {exc}")


# ------------------------------ CAMERA + VOTING ------------------------------
class CameraStream:
    def __init__(self, name: str, index: int):
        self.name = name
        self.index = index
        self.frame = None
        self.frame_id = 0
        self.captured_at = 0.0
        self.fps = 0.0
        self.error = ""
        self.lock = threading.Lock()
        self.stopped = False
        self.cap = None
        self.thread = threading.Thread(target=self._capture_loop, daemon=True, name=f"capture-{name}")

    def start(self):
        backend = cv2.CAP_DSHOW if os.name == "nt" else cv2.CAP_ANY
        self.cap = cv2.VideoCapture(self.index, backend)
        if not self.cap.isOpened():
            self.cap.release()
            self.cap = cv2.VideoCapture(self.index)
        if not self.cap.isOpened():
            self.error = f"Cannot open camera index={self.index}"
            error(f"[CAMERA ERROR] {self.name}: {self.error}")
            return self
        try:
            self.cap.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"MJPG"))
            self.cap.set(cv2.CAP_PROP_FRAME_WIDTH, CAM_WIDTH)
            self.cap.set(cv2.CAP_PROP_FRAME_HEIGHT, CAM_HEIGHT)
            self.cap.set(cv2.CAP_PROP_FPS, CAM_FPS)
            self.cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
            if hasattr(cv2, "CAP_PROP_AUTOFOCUS"):
                # Best effort only; fixed-focus cameras may ignore this property.
                self.cap.set(cv2.CAP_PROP_AUTOFOCUS, 1)
        except Exception:
            pass
        self.thread.start()
        return self

    def _capture_loop(self):
        count = 0
        t0 = time.monotonic()
        failed = 0
        while not self.stopped:
            ok, frame = self.cap.read()
            if not ok or frame is None:
                failed += 1
                time.sleep(0.01)
                if failed >= 50:
                    self.error = "Camera frame read failed"
                    failed = 0
                continue
            now = time.monotonic()
            with self.lock:
                self.frame = frame
                self.frame_id += 1
                self.captured_at = now
            count += 1
            elapsed = now - t0
            if elapsed >= 1.0:
                self.fps = count / elapsed
                count = 0
                t0 = now

    def latest(self):
        # Luồng thu chỉ thay tham chiếu; detector đọc ảnh và overlay dùng bản sao.
        with self.lock:
            return self.frame, self.frame_id, self.captured_at

    def stop(self):
        self.stopped = True
        if self.thread.is_alive():
            self.thread.join(timeout=2)
        if self.cap is not None:
            self.cap.release()


class Consensus:
    """Một phiên độc lập cho mỗi camera, tính theo thời điểm khung hình được thu."""

    def __init__(self):
        self.votes = deque()
        self.last_emitted = {}

    def add(self, item, frame_id, captured_at):
        now = time.monotonic()
        if now - captured_at > MAX_EVENT_LATENCY_S:
            return False
        while self.votes and (
            captured_at - self.votes[0][0] > VOTE_WINDOW_S
            or now - self.votes[0][0] > MAX_EVENT_LATENCY_S
        ):
            self.votes.popleft()

        plate = normalize_plate(item["plate"])
        bbox = item["bbox"]
        self.votes.append((captured_at, frame_id, plate, bbox))
        matches = {}
        for _, vote_frame, candidate, vote_box in self.votes:
            if bbox_iou(vote_box, bbox) >= 0.15:
                matches.setdefault(candidate, set()).add(vote_frame)

        agreeing = len(matches[plate])
        high_conf_single = (
            MIN_VOTES == 1 and item["mean_char_conf"] >= FAST_MEAN_CONF
            and item["min_char_conf"] >= FAST_MIN_CHAR_CONF
            and item["detector_conf"] >= FAST_PLATE_CONF
        )
        if agreeing < max(2, MIN_VOTES) and not high_conf_single:
            return False
        if any(len(frames) >= agreeing for candidate, frames in matches.items() if candidate != plate):
            return False

        self.last_emitted = {key: seen for key, seen in self.last_emitted.items() if now - seen < DEDUP_S}
        if plate in self.last_emitted:
            return False
        self.last_emitted[plate] = now
        self.votes = deque(vote for vote in self.votes if vote[2] != plate)
        return True


def draw_overlay(frame: np.ndarray, gate: str, items: list[dict]) -> np.ndarray:
    out = frame.copy()
    # Panel header.
    cv2.rectangle(out, (0, 0), (out.shape[1], 34), (28, 28, 28), -1)
    cv2.putText(out, f"{gate} | {out.shape[1]}x{out.shape[0]}", (10, 23),
                cv2.FONT_HERSHEY_SIMPLEX, 0.60, (255, 255, 255), 1, cv2.LINE_AA)
    for item in items:
        x1, y1, x2, y2 = item["bbox"]
        cv2.rectangle(out, (x1, y1), (x2, y2), (0, 210, 0), 2)
        text = item.get("plate") or "PLATE"
        cv2.putText(out, text, (x1, max(54, y1 - 8)), cv2.FONT_HERSHEY_SIMPLEX,
                    0.70, (0, 255, 0), 2, cv2.LINE_AA)
        crop_x1, crop_y1 = item.get("crop_origin", (x1, y1))
        for ch in item.get("chars", []):
            cx1 = int(crop_x1 + ch.x1)
            cy1 = int(crop_y1 + ch.y1)
            cx2 = int(crop_x1 + ch.x2)
            cy2 = int(crop_y1 + ch.y2)
            cv2.rectangle(out, (cx1, cy1), (cx2, cy2), (255, 100, 30), 1)
            cv2.putText(out, ch.text, (cx1, max(38, cy1 - 2)), cv2.FONT_HERSHEY_SIMPLEX,
                        0.38, (255, 255, 0), 1, cv2.LINE_AA)
    return out


latest_display = {gate: (0, []) for gate in CAMERAS}
display_lock = threading.Lock()


def recognize_frame(frame, gate, models, plate_fallback, char_fallback):
    regions = find_plate_regions(frame, gate, models)
    used_plate_fallback = not regions and plate_fallback
    if used_plate_fallback:
        regions = find_plate_regions(frame, gate, models, fallback=True)
    items = []
    for crop, bbox, confidence, origin in regions:
        result = recognize_plate_crop(crop, gate, models, char_fallback)
        item = {"bbox": bbox, "crop_origin": origin, "detector_conf": confidence}
        if result:
            item.update(result)
        items.append(item)
    return items, used_plate_fallback


def gate_worker(gate: str, camera: CameraStream, models, events: SimpleQueue):
    consensus = Consensus()
    last_frame_id = -1
    next_plate_fallback = 0.0
    next_char_fallback = 0.0
    while not stop_event.is_set():
        frame, frame_id, captured_at = camera.latest()
        if frame is None or frame_id == last_frame_id:
            stop_event.wait(0.005)
            continue
        last_frame_id = frame_id
        try:
            now = time.monotonic()
            try_char_fallback = now >= next_char_fallback
            items, used_plate_fallback = recognize_frame(
                frame, gate, models, now >= next_plate_fallback, try_char_fallback,
            )
            if used_plate_fallback:
                next_plate_fallback = now + FALLBACK_INTERVAL_S
            if items and try_char_fallback:
                next_char_fallback = now + 0.25
            for item in items:
                if item.get("plate") and consensus.add(item, frame_id, captured_at):
                    timestamp = datetime.now()
                    events.put((gate, item["plate"], timestamp))
                    emit_result(item["plate"], timestamp)
            with display_lock:
                latest_display[gate] = (captured_at, items)
        except Exception as exc:
            error(f"[ANPR ERROR] {gate}: {exc}")
            stop_event.wait(0.2)


def run_image(path, models):
    # imdecode hỗ trợ cả đường dẫn có dấu trên Windows.
    try:
        frame = cv2.imdecode(np.fromfile(path, dtype=np.uint8), cv2.IMREAD_COLOR)
    except (OSError, cv2.error) as exc:
        raise SystemExit(f"Không đọc được ảnh: {path}") from exc
    if frame is None:
        raise SystemExit(f"Không đọc được ảnh: {path}")
    start = time.perf_counter()
    items, _ = recognize_frame(frame, "CONG VAO", models, True, True)
    plates = [item["plate"] for item in items if item.get("plate")]
    for plate in plates:
        emit_result(plate, datetime.now())
    error(f"[ẢNH] {len(plates)} biển số đọc được / {len(items)} vùng phát hiện"
          f" | {(time.perf_counter() - start) * 1000:.0f} ms")
    return 0 if plates else 1


def main():
    parser = argparse.ArgumentParser(description="Nhận diện biển số bằng hai mô hình YOLO.")
    parser.add_argument("--image", type=Path, help="Thử trên một ảnh, không ghi sự kiện xe.")
    parser.add_argument("--plate-model", help="Đường dẫn bộ dò biển số cần thử.")
    args = parser.parse_args()
    if MIN_VOTES < 1 or MAX_PLATES_PER_FRAME < 1 or min(VOTE_WINDOW_S, MAX_EVENT_LATENCY_S) <= 0:
        parser.error("Kiểm tra ANPR_MIN_VOTES, ANPR_MAX_PLATES_PER_FRAME và các cửa sổ thời gian.")
    models = load_models(args.plate_model)
    if args.image is not None:
        return run_image(args.image, models)

    if len(set(CAMERAS.values())) != len(CAMERAS):
        parser.error("Cổng vào và cổng ra phải dùng hai chỉ số camera khác nhau.")
    upload = None
    try:
        from firebase_service import upload_vehicle_event as upload
    except ModuleNotFoundError as exc:
        if exc.name != "firebase_service":
            raise
        error("[FIREBASE] Thiếu firebase_service.py, chỉ ghi Excel.")
    ROOT.mkdir(parents=True, exist_ok=True)
    ensure_excel()
    active = load_active_plates()
    events = SimpleQueue()
    writer = threading.Thread(target=write_events, args=(events, active, upload), name="events")

    plate_model, plate_classes, char_model, _ = models
    try:
        blank = np.zeros((CAM_HEIGHT, CAM_WIDTH, 3), dtype=np.uint8)
        model_predict(plate_model, plate_model_lock, blank, PLATE_IMGSZ_IN, PLATE_CONF_IN,
                      1, classes=plate_classes)
        blank_crop = np.zeros((64, 240, 3), dtype=np.uint8)
        model_predict(char_model, char_model_lock, blank_crop, CHAR_IMGSZ_IN, CHAR_CONF_MIN, 10)
    except Exception as exc:
        raise SystemExit(f"Lỗi chạy thử mô hình YOLO: {exc}") from exc

    streams = {gate: CameraStream(gate, idx).start() for gate, idx in CAMERAS.items()}
    workers = []
    for gate, stream in streams.items():
        if stream.cap is not None and stream.cap.isOpened():
            worker = threading.Thread(target=gate_worker, args=(gate, stream, models, events),
                                      daemon=True, name=f"recognize-{gate}")
            workers.append(worker)

    if not workers:
        for stream in streams.values():
            stream.stop()
        raise SystemExit("Không mở được camera nào. Kiểm tra chỉ số camera ANPR_CAM_IN/ANPR_CAM_OUT.")

    window = "SMART PARKING - CAMERA VAO / CAMERA RA"
    writer.start()
    for worker in workers:
        worker.start()
    try:
        if SHOW_WINDOW:
            cv2.namedWindow(window, cv2.WINDOW_NORMAL)
            cv2.resizeWindow(window, 1280, 420)
        while True:
            if SHOW_WINDOW:
                panels = []
                for gate, stream in streams.items():
                    frame, _, _ = stream.latest()
                    if frame is None:
                        frame = np.zeros((CAM_HEIGHT, CAM_WIDTH, 3), dtype=np.uint8)
                    with display_lock:
                        detected_at, items = latest_display[gate]
                    if time.monotonic() - detected_at > MAX_EVENT_LATENCY_S:
                        items = []
                    panel = draw_overlay(frame, gate, items)
                    target_w = DISPLAY_WIDTH
                    target_h = max(1, int(panel.shape[0] * target_w / max(1, panel.shape[1])))
                    panel = cv2.resize(panel, (target_w, target_h), interpolation=cv2.INTER_AREA)
                    panels.append(panel)
                common_height = max(panel.shape[0] for panel in panels)
                for index, panel in enumerate(panels):
                    if panel.shape[0] < common_height:
                        panels[index] = cv2.copyMakeBorder(
                            panel, 0, common_height - panel.shape[0], 0, 0, cv2.BORDER_CONSTANT,
                        )
                cv2.imshow(window, np.hstack(panels))
                key = cv2.waitKey(1) & 0xFF
                if key in (ord("q"), ord("Q"), 27):
                    break
            else:
                time.sleep(0.05)
    except KeyboardInterrupt:
        pass
    finally:
        stop_event.set()
        for worker in workers:
            worker.join()
        events.put(None)
        writer.join()
        for stream in streams.values():
            stream.stop()
        if SHOW_WINDOW:
            cv2.destroyAllWindows()


if __name__ == "__main__":
    raise SystemExit(main())
