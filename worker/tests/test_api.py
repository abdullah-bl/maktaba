"""HTTP contract with fake models: no weights, no GPU."""
import io
import json

import pytest
from fastapi.testclient import TestClient

from maktaba_worker.config import load_settings
from maktaba_worker.main import create_app
from maktaba_worker.models import Registry
from maktaba_worker.config import MODELS

TOKEN = "t" * 32


class FakeEmbedder:
    def __init__(self, spec, device):
        self.dimensions = spec.dimensions

    def encode(self, texts, task):
        vecs = []
        for t in texts:
            v = [0.0] * self.dimensions
            v[len(t) % self.dimensions] = 1.0
            vecs.append(v)
        return vecs, [i for i, t in enumerate(texts) if len(t) > 5000]


class FakeReranker:
    def __init__(self, spec, device):
        pass

    def score(self, query, docs):
        q = set(query.split())
        return [len(q & set(d.split())) / (len(q) or 1) for d in docs]


class Broken:
    def __init__(self, spec, device):
        raise RuntimeError("no weights here")


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setenv("WORKER_TOKEN", TOKEN)
    monkeypatch.setenv("WORKER_MODELS", "embeddinggemma,bge-m3,qwen3-reranker-0.6b")
    settings = load_settings()
    reg = Registry(settings, MODELS, {"embed": FakeEmbedder, "rerank": FakeReranker})
    with TestClient(create_app(settings, reg, preload=False)) as c:
        c.headers["X-Worker-Token"] = TOKEN
        yield c


def test_health_is_open_and_lists_models(client):
    r = client.get("/health", headers={"X-Worker-Token": ""})
    assert r.status_code == 200
    j = r.json()
    assert j["ok"] and j["version"]
    assert j["models"]["bge-m3"] == {"loaded": False, "kind": "embed"}
    assert set(j["queue"]) == {"parse", "embed"}


def test_token_required(client):
    r = client.get("/v1/config", headers={"X-Worker-Token": "wrong"})
    assert r.status_code == 401 and r.json()["error"]["code"] == "unauthorized"


def test_no_token_configured_is_503(monkeypatch):
    monkeypatch.delenv("WORKER_TOKEN", raising=False)
    with TestClient(create_app(load_settings(), preload=False)) as c:
        assert c.get("/health").status_code == 200
        r = c.get("/v1/config")
        assert r.status_code == 503 and r.json()["error"]["code"] == "unavailable"


def test_config(client):
    j = client.get("/v1/config").json()
    ids = [m["id"] for m in j["embedModels"]]
    assert "embeddinggemma" in ids and "bge-m3" in ids
    gemma = next(m for m in j["embedModels"] if m["id"] == "embeddinggemma")
    assert gemma["dimensions"] == 768 and gemma["prompts"]["query"].startswith("task:")
    assert j["rerankers"][0]["id"] == "qwen3-reranker-0.6b"
    assert j["limits"]["maxTextsPerEmbed"] == 64 and j["parse"]["maxSyncBytes"] == 25 * 1024 * 1024


def test_embed(client):
    r = client.post("/v1/embed", json={"model": "bge-m3", "texts": ["مرحبا", "x" * 6000], "task": "query"})
    assert r.status_code == 200, r.text
    j = r.json()
    assert j["dimensions"] == 1024 and len(j["vectors"]) == 2 and j["truncated"] == [1]
    assert client.get("/health").json()["models"]["bge-m3"]["loaded"] is True


def test_embed_errors(client):
    assert client.post("/v1/embed", json={"model": "nope", "texts": ["a"]}).json()["error"]["code"] == "model_not_found"
    r = client.post("/v1/embed", json={"model": "bge-m3", "texts": ["a"] * 65})
    assert r.status_code == 413
    r = client.post("/v1/embed", json={"model": "bge-m3", "texts": []})
    assert r.status_code == 422 and r.json()["error"]["code"] == "invalid_request"
    r = client.post("/v1/embed", json={"model": "bge-m3", "texts": ["a"], "task": "other"})
    assert r.json()["error"]["code"] == "invalid_request"


def test_model_load_failure_is_503(monkeypatch):
    monkeypatch.setenv("WORKER_TOKEN", TOKEN)
    settings = load_settings()
    reg = Registry(settings, MODELS, {"embed": Broken, "rerank": Broken})
    with TestClient(create_app(settings, reg, preload=False)) as c:
        r = c.post("/v1/embed", json={"model": "bge-m3", "texts": ["a"]}, headers={"X-Worker-Token": TOKEN})
        assert r.status_code == 503 and "no weights" in r.json()["error"]["message"]
        assert "error" in c.get("/health").json()["models"]["bge-m3"]


def test_rerank_sorted(client):
    body = {"model": "qwen3-reranker-0.6b", "query": "عاصمة السعودية",
            "candidates": [{"ref": "R1", "text": "جدة مدينة"}, {"ref": "R2", "text": "الرياض عاصمة السعودية", "title": "الرياض"}]}
    j = client.post("/v1/rerank", json=body).json()
    assert [s["ref"] for s in j["scores"]] == ["R2", "R1"]
    assert 0 <= j["scores"][1]["score"] <= j["scores"][0]["score"] <= 1
    body["candidates"] = body["candidates"] * 21
    assert client.post("/v1/rerank", json=body).status_code == 413


def _upload(client, name, data, options=None, ctype="text/plain"):
    files = {"file": (name, io.BytesIO(data), ctype)}
    return client.post("/v1/parse", files=files, data={"options": json.dumps(options or {"ocr": "auto"})})


def test_parse_markdown(client):
    md = "# دليل المكتبة\n\n## البحث\n\n" + "ابحث في مستنداتك بالعربية والإنجليزية. " * 40 + "\n\n| أ | ب |\n|---|---|\n| 1 | 2 |\n"
    r = _upload(client, "دليل.md", md.encode())
    assert r.status_code == 200, r.text
    j = r.json()
    assert j["title"] == "دليل المكتبة" and j["kind"] == "md" and j["language"] == "ar"
    assert j["sections"][1]["title"] == "البحث" and j["tables"][0]["chunkOrdinal"] is not None
    assert all(len(c["text"]) <= 1200 for c in j["chunks"])
    assert j["meta"]["elapsedMs"] >= 0 and j["wordCount"] > 200


def test_parse_txt_cp1256(client):
    text = "مقتطفات مختارة\n\nالعلم نور والجهل ظلام."
    j = _upload(client, "a.txt", text.encode("cp1256")).json()
    assert j["title"] == "مقتطفات مختارة" and "العلم نور" in j["chunks"][0]["text"]


def test_parse_errors(client):
    r = _upload(client, "virus.exe", b"MZ", ctype="application/octet-stream")
    assert r.status_code == 415 and r.json()["error"]["code"] == "unsupported_type"
    assert _upload(client, "empty.txt", b"").json()["error"]["code"] == "parse_failed"
    assert _upload(client, "a.txt", b"x", options={"ocr": "maybe"}).json()["error"]["code"] == "invalid_request"
    assert _upload(client, "bad.pdf", b"not a pdf", ctype="application/pdf").json()["error"]["code"] == "parse_failed"


def test_unknown_job(client):
    assert client.get("/v1/jobs/nope").status_code == 404
