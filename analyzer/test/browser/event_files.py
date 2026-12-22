"""Independently verify offline event downloads and observe empty analysis results."""

import base64
import gzip
import json
import re
from pathlib import Path

from playwright.sync_api import expect


def read_report(path):
    html = Path(path).read_bytes()
    match = re.search(
        rb'<script id="event-data" type="application/octet-stream" data-codec="(b64|b85)" data-size="(\d+)">([^<]+)</script>',
        html,
    )
    assert match, "Missing embedded event package"
    codec, size, payload = match.groups()
    if codec == b"b64":
        archive = base64.b64decode(payload, validate=True)
    else:
        alphabet = b"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-:+=^!/*?_()[]{}@%$#~|"
        mapping = bytes.maketrans(
            alphabet,
            b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~",
        )
        archive = base64.b85decode(payload.translate(mapping))
    raw = gzip.decompress(archive)
    assert len(raw) == int(size)
    header, pictures = raw.split(b"\n", 1)
    doc = json.loads(header)
    assert doc["schema"] == 3 and doc.pop("htmlVersion") == 1
    images = []
    offset = 0
    for mime, length in doc.pop("images"):
        data = pictures[offset : offset + length]
        assert len(data) == length
        images.append("data:" + mime + ";base64," + base64.b64encode(data).decode())
        offset += length
    assert offset == len(pictures)
    assert len(images) == len(set(images))
    for event in doc["events"]:
        if event["thumbnail"] is not None:
            event["thumbnail"] = images[event["thumbnail"]]
    return doc


def report_file(page, *, filtered=False, save_as=None):
    name = "导出当前筛选" if filtered else "导出事件"
    button = page.get_by_role("button", name=name, exact=True)
    expect(button).to_be_enabled()
    with page.expect_download(timeout=60000) as item:
        button.click()
    scope = "filtered" if filtered else "all"
    assert item.value.suggested_filename.endswith("-" + scope + ".html")
    if save_as:
        item.value.save_as(str(save_as))
    doc = read_report(item.value.path())
    assert doc["scope"] == scope
    return doc


def observe_empty_task(page):
    # Empty analyses have no downloadable report. Retain the coordinator's real terminal
    # metadata in the test only, without changing dispatch, callbacks or workbench state.
    page.evaluate("""() => {
      const Original = window.Worker;
      window.Worker = class extends Original {
        constructor(...args) {
          super(...args);
          if (args[1]?.name !== 'desk-coordinator') return;
          window.Worker = Original;
          let snapshot;
          this.addEventListener('message', ({data})=>{
            if(data.type!=='state')return;
            const s=data.state;
            snapshot??=s.snapshot;
            if(['done','failed','cancelled'].includes(s.status))
              window.emptyTaskResult = {...s,snapshot,
                errors:Object.fromEntries(s.files.filter(f=>f.error).map(f=>[f.id,f.error]))};
          });
        }
      };
    }""")


def empty_task(page):
    for name in ("导出事件", "导出当前筛选"):
        expect(page.get_by_role("button", name=name, exact=True)).to_be_disabled()
    expect(page.get_by_text("没有已确认事件", exact=True)).to_be_visible()
    result = page.evaluate("window.emptyTaskResult")
    assert result and result["count"] == 0 and result["events"] == []
    return result
