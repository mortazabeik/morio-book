import argparse
import json
import sys
from pathlib import Path

from offline_translate import Translator


def emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser()
    parser.add_argument("--models", required=True)
    args = parser.parse_args()
    translator = Translator(str(Path(args.models).expanduser()))

    for raw_line in sys.stdin:
        request = {}
        try:
            request = json.loads(raw_line)
            if not isinstance(request, dict):
                raise ValueError("درخواست ترجمه معتبر نیست.")
            request_id = request.get("id")
            method = request.get("method")
            params = request.get("params") or {}

            if method == "languages":
                languages = [
                    {
                        "code": language.code,
                        "name": language.name,
                        "installed": language.installed,
                        "downloadSize": language.download_size,
                        "supported": language.supported,
                        "builtin": language.builtin,
                    }
                    for language in translator.languages()
                ]
                emit({"id": request_id, "result": languages})
            elif method == "download":
                language_code = params.get("language")

                def report_progress(done, total):
                    emit({"event": "progress", "id": request_id, "language": language_code, "downloaded": done, "total": total})

                translator.download(language_code, progress=report_progress)
                emit({"id": request_id, "result": {"installed": True, "language": language_code}})
            elif method == "translate":
                text = params.get("text")
                target = params.get("targetLang")
                source = params.get("sourceLang")
                result = translator.translate(text, target=target, source=None if source == "auto" else source)
                emit({"id": request_id, "result": {"text": result.text, "source": result.source, "target": result.target}})
            else:
                emit({"id": request_id, "error": {"message": "درخواست ترجمهٔ آفلاین پشتیبانی نمی‌شود."}})
        except Exception as error:
            emit({"id": request.get("id") if isinstance(request, dict) else None, "error": {"message": str(error)}})


if __name__ == "__main__":
    main()
