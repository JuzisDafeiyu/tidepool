"""检测图片里是否含真人人脸

用 mediapipe 的 BlazeFace（真实人脸训练）而不是 OpenCV Haar：
Haar 对动漫脸误检严重，实测把赛博朋克猫判成真人；BlazeFace 对二次元召回很低。

再叠一层「照片纹理」校验，避免 DNN 偶发误检：
人脸框内 Laplacian 方差与灰度标准差同时达标才算真照片。
两层都过才判 realFaces > 0。

输出 JSON：ok / faces / realFaces / details
退出码：0 成功（结果看 JSON），2 读图失败，3 环境不可用
"""
import json
import sys

try:
    import cv2
    import numpy as np
except Exception as exc:  # noqa: BLE001
    print(json.dumps({"ok": False, "error": f"missing dependency: {exc}"}, ensure_ascii=False))
    sys.exit(3)

try:
    import mediapipe as mp
except Exception as exc:  # noqa: BLE001
    print(json.dumps({"ok": False, "error": f"mediapipe unavailable: {exc}"}, ensure_ascii=False))
    sys.exit(3)

# Windows 控制台默认 GBK，中文路径 / 中文报错都会乱码，统一走 UTF-8
try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:  # noqa: BLE001
    pass


def imread_unicode(path):
    """cv2.imread 读不了中文路径，用 fromfile + imdecode 绕开"""
    try:
        buffer = np.fromfile(path, dtype=np.uint8)
    except Exception:  # noqa: BLE001
        return None
    if buffer.size == 0:
        return None
    return cv2.imdecode(buffer, cv2.IMREAD_COLOR)


MAX_SIDE = 1280

# 照片纹理下限：二次元平涂区域达不到，真人皮肤/毛发很容易超过
LAP_VAR_MIN = 25.0
GRAY_STD_MIN = 12.0


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "missing image path"}, ensure_ascii=False))
        sys.exit(2)

    img = imread_unicode(sys.argv[1])
    if img is None:
        print(json.dumps({"ok": False, "error": "cannot read image"}, ensure_ascii=False))
        sys.exit(2)

    height, width = img.shape[:2]
    if max(height, width) > MAX_SIDE:
        scale = MAX_SIDE / float(max(height, width))
        img = cv2.resize(img, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)

    rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)

    try:
        with mp.solutions.face_detection.FaceDetection(
            model_selection=1, min_detection_confidence=0.5
        ) as detector:
            result = detector.process(rgb)
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": f"face detector failed: {exc}"}, ensure_ascii=False))
        sys.exit(3)

    h, w = gray.shape
    details = []
    real_faces = 0

    for detection in result.detections or []:
        box = detection.location_data.relative_bounding_box
        x = max(0, int(box.xmin * w))
        y = max(0, int(box.ymin * h))
        bw = min(w - x, int(box.width * w))
        bh = min(h - y, int(box.height * h))
        if bw <= 0 or bh <= 0:
            continue

        roi = gray[y : y + bh, x : x + bw]
        if roi.size == 0:
            continue

        lap_var = float(cv2.Laplacian(roi, cv2.CV_64F).var())
        gray_std = float(roi.std())
        score = float(detection.score[0]) if detection.score else 0.0

        is_real = lap_var >= LAP_VAR_MIN and gray_std >= GRAY_STD_MIN
        if is_real:
            real_faces += 1

        details.append(
            {
                "box": [x, y, bw, bh],
                "score": round(score, 3),
                "lapVar": round(lap_var, 1),
                "grayStd": round(gray_std, 1),
                "real": is_real,
            }
        )

    print(
        json.dumps(
            {
                "ok": True,
                "width": int(img.shape[1]),
                "height": int(img.shape[0]),
                "faces": len(details),
                "realFaces": real_faces,
                "details": details,
            },
            ensure_ascii=False,
        )
    )
    sys.exit(0)


if __name__ == "__main__":
    main()
