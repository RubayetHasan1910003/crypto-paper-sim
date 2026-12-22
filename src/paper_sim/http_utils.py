from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any


@dataclass(slots=True)
class HttpResponse:
    status_code: int
    body_text: str

    def json(self) -> Any:
        if not self.body_text.strip():
            return None
        return json.loads(self.body_text)


def http_request(
    method: str,
    url: str,
    *,
    params: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    json_body: dict[str, Any] | None = None,
    timeout_sec: float = 12.0,
) -> HttpResponse:
    full_url = url
    if params:
        query_str = urllib.parse.urlencode({k: str(v) for k, v in params.items()})
        sep = "&" if "?" in full_url else "?"
        full_url = f"{full_url}{sep}{query_str}"

    req_headers: dict[str, str] = {
        "Accept": "application/json",
        "User-Agent": "crypto-paper-sim/0.1.0",
    }
    if headers:
        req_headers.update(headers)

    data_bytes: bytes | None = None
    if json_body is not None:
        req_headers["Content-Type"] = "application/json"
        data_bytes = json.dumps(json_body).encode("utf-8")

    req = urllib.request.Request(
        url=full_url,
        data=data_bytes,
        headers=req_headers,
        method=method.upper(),
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return HttpResponse(status_code=int(resp.status), body_text=raw)
    except urllib.error.HTTPError as err:
        err_body = ""
        try:
            err_body = err.read().decode("utf-8", errors="replace")
        except Exception:
            err_body = str(err.reason)
        return HttpResponse(status_code=int(err.code), body_text=err_body)
