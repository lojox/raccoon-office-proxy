#!/usr/bin/env python3
"""为技能包脚本统一换行符与编码。

用法: python normalize.py <skill_root>

规则:
  - *.cmd  -> CRLF, 纯 ASCII
  - *.ps1  -> CRLF, UTF-8 with BOM
  - *.mjs / *.json / *.md -> LF, UTF-8 without BOM
"""
import sys
from pathlib import Path

ROOT = Path(sys.argv[1]).resolve()


def normalize(path: Path) -> str:
    raw = path.read_bytes()
    text = raw.decode('utf-8-sig', errors='strict')
    text = text.replace('\r\n', '\n')
    suffix = path.suffix.lower()
    if suffix == '.cmd':
        path.write_bytes(text.replace('\n', '\r\n').encode('ascii'))
        return 'ascii/CRLF'
    if suffix == '.ps1':
        path.write_bytes(b'\xef\xbb\xbf' + text.replace('\n', '\r\n').encode('utf-8'))
        return 'utf-8-bom/CRLF'
    path.write_bytes(text.encode('utf-8'))
    return 'utf-8/LF'


def main() -> int:
    for p in sorted(ROOT.rglob('*')):
        if p.is_file() and p.suffix.lower() in {'.cmd', '.ps1', '.mjs', '.json', '.md'}:
            print(f'{p.relative_to(ROOT)} -> {normalize(p)}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
