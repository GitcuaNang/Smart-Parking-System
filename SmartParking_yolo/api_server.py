from fastapi import FastAPI, File, UploadFile
from fastapi.middleware.cors import CORSMiddleware
import cv2
import numpy as np

from smartparking_anpr_optimized import load_models, recognize_frame

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

print("Đang nạp mô hình YOLO...")
models = load_models(None)

# Warm-up 1 lần lúc khởi động để lần quét đầu tiên trên Web không bị trễ
_blank = np.zeros((320, 320, 3), dtype=np.uint8)
recognize_frame(_blank, "CONG VAO", models, plate_fallback=False, char_fallback=False)
print("Sẵn sàng nhận diện!")

@app.post("/api/scan-plate")
async def scan_plate(file: UploadFile = File(...)):
    contents = await file.read()
    nparr = np.frombuffer(contents, np.uint8)
    img = cv2.imdecode(nparr, cv2.IMREAD_COLOR)

    if img is None:
        return {"status": "error", "license_plate": None}

    # Tắt fallback (False) để quét nhanh gấp 3 lần trên CPU
    items, _ = recognize_frame(img, "CONG VAO", models, plate_fallback=False, char_fallback=False)
    plates = [item["plate"] for item in items if item.get("plate")]

    if plates:
        return {"status": "success", "license_plate": plates[0]}

    return {"status": "not_found", "license_plate": None}

#python -m uvicorn api_server:app --host 0.0.0.0 --port 8000