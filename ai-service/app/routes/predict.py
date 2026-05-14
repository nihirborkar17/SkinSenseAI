from fastapi import APIRouter, File, UploadFile, Form, HTTPException
from PIL import Image
import io
import numpy as np
from typing import Optional
from datetime import datetime

router = APIRouter()
analyzer = None

def get_analyzer():
    global analyzer
    if analyzer is None:
        raise HTTPException(status_code=500, detail="Model not loaded")
    return analyzer

@router.post("/predict")
async def predict_skin_condition(
    image: UploadFile = File(..., description="Skin image to analyze"),
    consentId: Optional[str] = Form(None),
    timestamp: Optional[str] = Form(None)
):
    try:
        if not image.content_type.startswith("image/"):
            raise HTTPException(status_code=400, detail="File must be an image (JPEG/PNG)")

        contents = await image.read()
        pil_image = Image.open(io.BytesIO(contents)).convert("RGB")

        model_analyzer = get_analyzer()
        result = model_analyzer.analyze(pil_image)

        # ✅ Layer 0: Binary classifier OOD gate (must be FIRST)
        if result.get("is_ood"):
            raise HTTPException(
                status_code=400,
                detail=result.get("message", "Please upload a clear image of a skin lesion.")
            )

        # Safe to access these now
        confidence = float(result["confidence"])
        class_name = result["top_class"]
        all_probs = {
            item["class"]: item["probability"] / 100.0
            for item in result.get("all_classes", [])
        }

        # ✅ Layer 1: Confidence threshold
        CONFIDENCE_THRESHOLD = 50
        if confidence < CONFIDENCE_THRESHOLD:
            raise HTTPException(
                status_code=400,
                detail="The image does not appear to be a clear dermatological lesion. Please upload a clearer image."
            )

        # ✅ Layer 2: Entropy check
        probs_array = np.array(list(all_probs.values()))
        entropy = -np.sum(probs_array * np.log(probs_array + 1e-10))
        ENTROPY_THRESHOLD = 1.5

        if entropy > ENTROPY_THRESHOLD:
            raise HTTPException(
                status_code=400,
                detail="The model is uncertain about this image. Please ensure it shows a clear skin lesion."
            )

        # ✅ Layer 3: Top-2 margin check
        sorted_probs = sorted(all_probs.items(), key=lambda x: x[1], reverse=True)
        margin = sorted_probs[0][1] - sorted_probs[1][1]
        MARGIN_THRESHOLD = 0.15

        if margin < MARGIN_THRESHOLD:
            raise HTTPException(
                status_code=400,
                detail="The model cannot confidently distinguish between conditions. Please upload a clearer image."
            )

        # ✅ All checks passed — return prediction
        return {
            "success": True,
            "prediction": {
                "condition": result["top_class_full"],
                "confidence": result["confidence"] / 100.0,
                "severity_label": result["severity_label"],
                "severity_level": result["severity_level"],
                "severity_color": result["severity_color"],
                "severity_score": result["severity_score"],
                "top_class": result["top_class"],
                "top_predictions": [
                    {
                        "condition": pred["full_name"],
                        "class_code": pred["class"],
                        "confidence": pred["probability"] / 100.0
                    }
                    for pred in result["all_classes"][:5]
                ],
                "disclaimer": result["disclaimer"]
            },
            "metadata": {
                "consent_id": consentId,
                "timestamp": timestamp or datetime.utcnow().isoformat() + "Z",
                "processing_time": None
            }
        }

    except HTTPException:
        raise  # ✅ Let HTTPExceptions pass through untouched

    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Prediction failed: {str(e)}")
