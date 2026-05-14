import torch
import torch.nn as nn
from torchvision import transforms, models
from PIL import Image


class LesionBinaryClassifier:
    """
    Binary classifier: lesion (0) vs normal skin / non-skin (1)
    ImageFolder assigns alphabetically: lesion=0, normal=1
    So sigmoid output = P(normal), therefore lesion_prob = 1 - prob
    """

    def __init__(self, model_path: str = None, threshold: float = 0.5):
        self.threshold = threshold

        # ✅ MPS for Apple Silicon
        if torch.cuda.is_available():
            self.device = torch.device("cuda")
        elif torch.backends.mps.is_available():
            self.device = torch.device("mps")
        else:
            self.device = torch.device("cpu")

        # ✅ Fixed deprecation warning
        self.model = models.mobilenet_v3_small(
            weights=models.MobileNet_V3_Small_Weights.IMAGENET1K_V1
        )
        self.model.classifier[-1] = nn.Linear(
            self.model.classifier[-1].in_features, 1
        )

        if model_path:
            try:
                self.model.load_state_dict(
                    torch.load(model_path, map_location=self.device)
                )
                print(f"  [BinaryClassifier] Loaded from {model_path}")
            except FileNotFoundError:
                print(f"  [BinaryClassifier] ⚠️  No checkpoint at {model_path}")

        self.model.to(self.device)
        self.model.eval()

        self.transform = transforms.Compose([
            transforms.Resize((224, 224)),
            transforms.ToTensor(),
            transforms.Normalize([0.485, 0.456, 0.406],
                                 [0.229, 0.224, 0.225])
        ])

    def predict(self, pil_image: Image.Image) -> dict:
        tensor = self.transform(pil_image).unsqueeze(0).to(self.device)

        with torch.no_grad():
            logit = self.model(tensor)
            prob  = torch.sigmoid(logit).item()

        # ✅ sigmoid = P(normal) since normal=1, so lesion_prob = 1 - prob
        lesion_prob = 1.0 - prob
        is_lesion   = lesion_prob >= self.threshold

        return {
            "is_lesion":          is_lesion,
            "lesion_probability": round(lesion_prob, 4),
            "message": (
                "Skin lesion detected" if is_lesion
                else f"No lesion detected (confidence: {lesion_prob:.0%}). "
                     f"Please upload a clear image of a skin lesion or condition."
            )
        }
