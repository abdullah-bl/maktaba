#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Prints a one-line preview of every cleaned source (for eyeballing the cleaner)."""
import re
import sys
from pathlib import Path

RAW = Path(__file__).resolve().parent / 'raw'
for f in sorted(RAW.glob('*.html')):
    if f.name.endswith('.page.html'):
        continue
    h = f.read_text(encoding='utf-8')
    text = ' '.join(re.sub(r'<[^>]+>', ' ', h).split())
    heads = re.findall(r'<h[23]>(.*?)</h[23]>', h)[:3]
    tags = {t: len(re.findall(f'<{t}[ >]', h)) for t in ('div', 'table', 'sup', 'ul', 'dl')}
    print(f"{f.stem:12} div{tags['div']:3} tbl{tags['table']:3} sup{tags['sup']:3} ul{tags['ul']:3} dl{tags['dl']:3}"
          f" | {text[:70]} | {' / '.join(heads)[:60]}")
