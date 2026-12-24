"""Convert one file to markdown with MarkItDown. Used by the RAG task."""

import json
import sys

from markitdown import (
    FileConversionException,
    MarkItDown,
    MissingDependencyException,
    StreamInfo,
    UnsupportedFormatException,
)


def fail(message: str) -> None:
    sys.stdout.write(json.dumps({"error": message}) + "\n")
    sys.exit(1)


def main() -> None:
    try:
        request = json.load(sys.stdin)
    except json.JSONDecodeError:
        fail("request body must be JSON")
        return
    if not isinstance(request, dict):
        fail("request body must be a JSON object")
        return
    path = request.get("path")
    if not isinstance(path, str) or not path:
        fail("path is required")
        return
    filename = request.get("filename") if isinstance(request.get("filename"), str) else ""
    mime = request.get("mime") if isinstance(request.get("mime"), str) else ""
    if not filename:
        filename = path.rsplit("/", 1)[-1]
    extension = ""
    if "." in filename:
        extension = filename[filename.rfind("."):]
    stream_info = StreamInfo(
        mimetype=mime or None,
        extension=extension or None,
        filename=filename,
        local_path=path,
    )
    converter = MarkItDown(enable_plugins=False)
    try:
        result = converter.convert_local(path, stream_info=stream_info)
    except UnsupportedFormatException as error:
        fail(str(error) or "MarkItDown does not support this file.")
        return
    except FileConversionException as error:
        fail(str(error) or "MarkItDown could not convert this file.")
        return
    except MissingDependencyException as error:
        fail(str(error) or "MarkItDown is missing a converter dependency.")
        return
    except Exception as error:
        fail(str(error) or "MarkItDown conversion failed.")
        return
    markdown = result.markdown if isinstance(result.markdown, str) else ""
    if not markdown.strip():
        fail("MarkItDown returned empty markdown.")
        return
    sys.stdout.write(json.dumps({"markdown": markdown}) + "\n")


if __name__ == "__main__":
    main()
