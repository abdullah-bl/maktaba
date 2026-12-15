#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Builder for the Arabic sample library of Maktaba (مكتبة).

Every text is either a public-domain classic / official document transcribed on
Arabic Wikisource, or CC BY-SA encyclopedia text from Wikipedia. No user data.

    uv venv ~/.sandbox/venvs/maktaba-samples --python 3.13
    uv pip install --python ~/.sandbox/venvs/maktaba-samples/bin/python \
        python-docx python-pptx openpyxl pillow pymupdf
    ~/.sandbox/venvs/maktaba/samples/bin/python samples/_build/build.py all

Stages: fetch (network) -> pdf -> office -> texts -> scan -> check
Needs google-chrome and pdftoppm. Intermediates stay in samples/_build/.
"""
import html
import json
import random
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from html.parser import HTMLParser
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent                     # samples/
RAW = HERE / 'raw'
CHROME = '/usr/bin/google-chrome'
PROFILE = Path.home() / '.hermes/cache/scratch/maktaba-chrome-profile'
UA = {'User-Agent': 'MaktabaSampleBuilder/0.1 (one-off local sample builder)'}
WS, WP = 'ar.wikisource.org', 'ar.wikipedia.org'

# key, site, page title, word cap, heading, byline, output file
SOURCES = [
    dict(key='ibn-khaldun', site=WS, title='مقدمة ابن خلدون/القسم الأول من تفصيل الكلام على هذه الجغرافيا', cap=4200,
         h1='مقدمة ابن خلدون', h2='القسم الأول من تفصيل الكلام على هذه الجغرافيا', by='ابن خلدون',
         out='مقدمة-ابن-خلدون-الجغرافيا.pdf'),
    dict(key='kalila', site=WS, title='كليلة ودمنة (الأميرية، 1937)/باب الفحص عن أمر دمنة', cap=3400,
         h1='كليلة ودمنة', h2='باب الفحص عن أمر دمنة', by='طبعة الأميرية، 1937',
         out='كليلة-ودمنة-باب-الفحص-عن-أمر-دمنة.pdf'),
    dict(key='forum', site=WS, title='البرنامج التنفيذي لمنتدى التعاون الصيني العربي بين عامي 2024-2026', cap=3800,
         h1='البرنامج التنفيذي لمنتدى التعاون الصيني العربي بين عامي 2024-2026', by='وثيقة رسمية',
         out='البرنامج-التنفيذي-منتدى-التعاون-الصيني-العربي-2024-2026.pdf'),
    dict(key='unsc', site=WS, title='قرار مجلس الأمن الدولي رقم 2567', cap=3800,
         h1='قرار مجلس الأمن الدولي رقم 2567', by='مجلس الأمن الدولي', out='قرار-مجلس-الأمن-2567.pdf'),
    dict(key='udhr', site=WS, title='الإعلان العالمي لحقوق الإنسان', cap=1400,
         h1='الإعلان العالمي لحقوق الإنسان', by='الأمم المتحدة', out='الإعلان-العالمي-لحقوق-الإنسان.pdf'),
    dict(key='hariri', site=WS, title='مقامات الحريري/المقامة الإسكندرية', cap=1000,
         h1='المقامة الإسكندرية', h2='من مقامات الحريري', by='الحريري',
         out='مقامات-الحريري-المقامة-الإسكندرية.pdf'),
    dict(key='risala', site=WS, title='مجلة الرسالة/العدد 896/(الفكاهة في شعر المتنبي)', cap=1100,
         h1='الفكاهة في شعر المتنبي', h2='مجلة الرسالة — العدد 896', by='من مجلة الرسالة',
         out='مجلة-الرسالة-الفكاهة-في-شعر-المتنبي.pdf'),
    dict(key='antara', site=WS, title='هل غادر الشعراء من متردم (معلقة)', cap=800,
         h1='هل غادر الشعراء من متردم', h2='معلقة عنترة بن شداد', by='عنترة بن شداد', out='معلقة-عنترة.pdf'),
    dict(key='lamiat', site=WS, title='لامية العجم', cap=700,
         h1='لامية العجم', by='الطغرائي', out='لامية-العجم.pdf'),
    dict(key='ai', site=WP, title='ذكاء اصطناعي', cap=3200, out='الذكاء-الاصطناعي.pdf'),
    dict(key='aramco', site=WP, title='أرامكو السعودية', cap=3000, out='أرامكو-السعودية.pdf'),
    dict(key='energy', site=WP, title='الطاقة المتجددة في السعودية', cap=3600, out='الطاقة-المتجددة-في-السعودية.pdf', extra='energy'),
    dict(key='riyadh-ar', site=WP, title='الرياض', cap=1300),
    dict(key='riyadh-en', site='en.wikipedia.org', title='Riyadh', cap=1100),
    dict(key='abdulaziz', site=WP, title='عبد العزيز آل سعود', cap=2400),
    dict(key='genai', site=WP, title='ذكاء اصطناعي توليدي', cap=1500),
    dict(key='quantum', site=WP, title='ميكانيكا الكم', cap=2600, out='ميكانيكا-الكم.pdf'),
]
BY_WIKI = 'من ويكيبيديا — النص مرخّص بترخيص المشاع الإبداعي: النسبة إلى المؤلف والمشاركة على قدم المساواة'
BILINGUAL = 'ملخص ثنائي اللغة - الرياض.pdf'


# ---------------------------------------------------------------- fetching
def get(url, tries=6):
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code == 429 and i < tries - 1:
                time.sleep(10 * (i + 1))
                continue
            raise
        except urllib.error.URLError:
            if i == tries - 1:
                raise
            time.sleep(5)


def api(site, **params):
    params.update({'format': 'json', 'formatversion': '2'})
    url = f'https://{site}/w/api.php?' + urllib.parse.urlencode(params)
    d = json.loads(get(url).decode('utf-8'))
    time.sleep(1.5)
    return d


class Clean(HTMLParser):
    """Keeps readable article HTML; drops chrome, references, infoboxes, images."""
    DROP = {
        'infobox', 'navbox', 'vertical-navbox', 'references', 'reflist', 'refbegin', 'mw-editsection',
        'mw-empty-elt', 'toc', 'mw-authority-control', 'navbox-inner', 'metadata', 'mbox', 'hatnote',
        'navigation-not-searchable', 'thumb', 'thumbinner', 'mw-references-wrap', 'reference', 'noprint',
        'mw-file', 'gallery', 'gallerybox', 'catlinks', 'mw-category-list', 'shortdescription', 'dablink',
        'wst-header', 'header', 'licenseContainer', 'licensetpl', 'licenseTag', 'pagenum', 'ws-noexport',
    'figure', 'figcaption', 'thumbcaption', 'mwe-math-element', 'mwe-math-fallback-image-inline',
        'sisterproject', 'mw-metadata', 'ws-summary', 'sidebar', 'columns', 'coords', 'nomobile',
    }
    DROP_IDS = {'header', 'toc', 'catlinks', 'coordinates', 'license'}
    DROP_TAGS = {'figure', 'figcaption', 'style', 'sup'}   # by tag name (DROP is matched against class tokens only)
    VOID = {'br', 'img', 'hr', 'meta', 'link', 'input', 'col', 'wbr', 'source'}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out, self.skip, self.stack = [], 0, []

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        cls = (a.get('class') or '').split()
        if tag in ('style', 'script'):
            self.skip += 1
            return
        if self.skip:
            if tag not in self.VOID:
                self.skip += 1
            return
        if tag in self.DROP_TAGS or tag in self.VOID and tag != 'br' or any(c in self.DROP for c in cls) or a.get('id') in self.DROP_IDS:
            if tag not in self.VOID:
                self.skip += 1   # += (not = 1): a dropped block nested in another must not re-open the outer one
            return
        if tag in ('a', 'span', 'b', 'i', 'small', 'big', 'cite', 'em', 'strong'):
            if tag in ('span', 'a'):
                self.out.append(' ')
            return
        self.out.append(f'<{tag}>')
        if tag not in self.VOID:
            self.stack.append(tag)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if self.stack and self.stack[-1] == tag:
            self.stack.pop()

    def handle_endtag(self, tag):
        if self.skip:
            self.skip -= 1
            return
        if tag in self.stack:
            while self.stack:
                t = self.stack.pop()
                self.out.append(f'</{t}>')
                if t == tag:
                    break

    def handle_data(self, data):
        if not self.skip:
            self.out.append(html.escape(data, quote=False))


def _txt(h):
    return re.sub(r'<[^>]+>', '', h)


def _norm(x):
    x = re.sub(r'[\u064B-\u0652\u0670\u0640\s\W_]+', ' ', x)
    return x.strip()


def clean(src, title=''):
    c = Clean()
    c.feed(src)
    for t in reversed(c.stack):
        c.out.append(f'</{t}>')
    out = ''.join(c.out)
    out = re.sub(r'[ \t\r\n]+', ' ', out)
    out = re.sub(r' (<(?:h[1-6]|p|li|tr|table|ul|ol|blockquote|div)>)+', r' \1', out)
    out = re.sub(r'\s{2,}', ' ', out).strip()
    # Shells the link/stripper leaves behind: navigation tables that were only links, a table-of-contents line,
    # and (at the top of a page only) a line that merely repeats the page title.
    out = re.sub(r'<table>.*?</table>', lambda m: '' if len(_txt(m.group(0)).strip()) < 12 else m.group(0), out, flags=re.S)
    nt = _norm(title)[:30]

    def _junk(m):
        x = _txt(m.group(0)).strip()
        if x.count('|') >= 6:
            return True
        nx = _norm(x)
        return bool(nt) and m.start() < 1200 and len(nx) > 5 and nt.startswith(nx[:30])

    out = re.sub(r'<p>.*?</p>', lambda m: '' if _junk(m) else m.group(0), out, flags=re.S).strip()
    # Reference / external-link tails (link rot, Wayback notes): drop such a heading together with the
    # content that follows it, when it sits in the last part of the page.
    TAIL = {'وصلات خارجية', 'روابط خارجية', 'مراجع', 'المراجع', 'مصادر', 'اقرأ أيضا', 'انظر أيضا',
            'اقرأ أيضًا', 'انظر أيضًا', 'قراءة إضافية', 'قراءة أخرى'}

    def _tail(m):
        if m.start() > 0.6 * len(out) and _norm(_txt(m.group(2))) in TAIL:
            return ''
        return m.group(0)

    return re.sub(r'(?s)<(h[1-6])>(.*?)</\1>.*?(?=<(?:h[1-6])>|$)', _tail, out).strip()


def cap_words(h, cap):
    parts = re.split(r'(?=<)(?=<(?:h[1-6]|p|li|dd|dt|blockquote|tr|figcaption)\b)', h)
    out, n = [], 0
    for part in parts:
        w = len(re.sub(r'<[^>]+>', ' ', part).split())
        if n and n + w > cap:
            break
        out.append(part)
        n += w
    return ''.join(out), n


def fetch():
    RAW.mkdir(parents=True, exist_ok=True)
    for s in SOURCES:
        d = api(s['site'], action='parse', page=s['title'], prop='text', redirects=1, disabletoc=1)
        if 'error' in d:
            print('ERR', s['key'], d['error'].get('code'))
            continue
        body, n = cap_words(clean(d['parse']['text'], d['parse']['title']), s['cap'])
        s['resolved'] = d['parse']['title']
        (RAW / f"{s['key']}.html").write_text(body, encoding='utf-8')
        print(f"{s['key']:12} {n:5} words  {d['parse']['title'][:50]}")
    (RAW / '_meta.json').write_text(json.dumps({s['key']: s['resolved'] for s in SOURCES if s.get('resolved')},
                                               ensure_ascii=False, indent=1), encoding='utf-8')


def load_meta():
    """Stages after `fetch` run in a fresh process: bring back the resolved page titles `fetch` saved."""
    f = RAW / '_meta.json'
    if f.exists():
        for s in SOURCES:
            s.setdefault('resolved', json.loads(f.read_text(encoding='utf-8')).get(s['key'], s['title']))


# ---------------------------------------------------------------- html + pdf
CSS = """
@page { size: A4; margin: 20mm 18mm 18mm; }
html { -webkit-print-color-adjust: exact; }
body { font-family: "IBM Plex Sans Arabic", sans-serif; font-size: 11.5pt; line-height: 1.9; color: #141414; }
h1 { font-family: "Amiri", serif; font-weight: 700; font-size: 24pt; line-height: 1.5; margin: 0 0 2mm; }
h2 { font-family: "Amiri", serif; font-weight: 700; font-size: 16pt; line-height: 1.5; margin: 8mm 0 3mm;
     border-bottom: 1px solid #c4c0b6; padding-bottom: 1mm; }
h3 { font-size: 13pt; line-height: 1.6; margin: 6mm 0 2mm; }
h4 { font-size: 12pt; margin: 5mm 0 2mm; }
p, li, dd, dt, blockquote, figcaption, div { unicode-bidi: plaintext; }
p { margin: 0 0 3mm; text-align: justify; }
.byline { font-size: 12pt; color: #555; margin: 0 0 1mm; }
.sub { font-family: "Amiri", serif; font-size: 15pt; color: #333; margin: 0 0 3mm; }
table { border-collapse: collapse; width: 100%; font-size: 9.5pt; margin: 3mm 0; }
td, th { border: 1px solid #9a968c; padding: 1.5mm 2mm; text-align: right; vertical-align: top; }
th { background: #f1eee7; }
ul, ol { margin: 0 0 3mm 0; padding: 0 7mm 0 0; }
li { margin-bottom: 1mm; }
blockquote { margin: 3mm 2mm; padding: 0 4mm 0 0; border-right: 3px solid #c4c0b6; }
figure { margin: 6mm 0; text-align: center; break-inside: avoid; }
figcaption { font-size: 10pt; color: #333; margin-top: 2mm; }
.tcap { caption-side: top; font-size: 10pt; color: #333; padding-bottom: 1mm; text-align: center; }
.note { font-size: 8.5pt; color: #666; margin-top: 8mm; border-top: 1px solid #d5d1c6; padding-top: 2mm; }
.en { direction: ltr; text-align: left; font-family: "IBM Plex Sans", "DejaVu Sans", sans-serif; }
.en h1, .en h2 { font-family: "IBM Plex Sans", "DejaVu Sans", sans-serif; border: 0; }
hr { border: 0; border-top: 2px solid #c4c0b6; margin: 8mm 0; }
"""


def page(title, body, lang='ar'):
    d = 'rtl' if lang == 'ar' else 'ltr'
    return (f'<!doctype html><html lang="{lang}" dir="{d}"><head><meta charset="utf-8">'
            f'<title>{html.escape(title)}</title><style>{CSS}</style></head><body>{body}</body></html>')


def note(site):
    name = 'ويكي مصدر' if 'wikisource' in site else 'Wikipedia' if site.startswith('en.') else 'ويكيبيديا'
    lic = 'CC BY-SA' if 'wikisource' not in site else 'نص ملكية عامة'
    return f'<p class="note" dir="rtl" lang="ar">وثيقة تجريبية لأغراض اختبار مكتبة «مكتبة» — المصدر: {name} ({lic}).</p>'


def print_pdf(src, dst):
    if dst.exists():
        dst.unlink()
    cmd = [CHROME, '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
           f'--user-data-dir={PROFILE}', '--no-pdf-header-footer', '--virtual-time-budget=6000',
           f'--print-to-pdf={dst}', src.as_uri()]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
    if not dst.exists():
        raise RuntimeError(f'chrome failed for {dst.name}: {r.stderr[-300:]}')


def shot_png(src, dst, size='1000,1414'):
    if dst.exists():
        dst.unlink()
    cmd = [CHROME, '--headless=new', '--disable-gpu', '--no-first-run', f'--user-data-dir={PROFILE}',
           '--hide-scrollbars', '--window-size=' + size, '--virtual-time-budget=3000', f'--screenshot={dst}', src.as_uri()]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if not dst.exists():
        raise RuntimeError(f'chrome screenshot failed: {r.stderr[-300:]}')


HEAD = lambda s: (f"<h1>{html.escape(s['h1'])}</h1>" + (f"<p class='sub'>{html.escape(s['h2'])}</p>" if s.get('h2') else '')
                  + f"<p class='byline'>{html.escape(s['by'])}</p>" if s.get('by') else
                  f"<h1>{html.escape(s['resolved'].replace('_', ' '))}</h1><p class='byline'>{BY_WIKI}</p>")

ENERGY_EXTRA = """
<figure>
<svg viewBox="0 0 760 250" width="760" height="250" xmlns="http://www.w3.org/2000/svg" role="img"
     aria-label="مخطط مسار الطاقة في نظام كهروضوئي متصل بالشبكة">
  <defs><marker id="a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
    <path d="M0,0 L10,5 L0,10 z" fill="#141414"/></marker></defs>
  <g font-family="IBM Plex Sans Arabic" font-size="17" text-anchor="middle" fill="#141414">
    <rect x="590" y="50" width="150" height="60" rx="8" fill="#eef3ee" stroke="#2f5d50" stroke-width="2"/>
    <text x="665" y="86">الألواح الشمسية</text>
    <rect x="380" y="50" width="150" height="60" rx="8" fill="#eef3ee" stroke="#2f5d50" stroke-width="2"/>
    <text x="455" y="86">العاكس</text>
    <rect x="170" y="50" width="150" height="60" rx="8" fill="#eef3ee" stroke="#2f5d50" stroke-width="2"/>
    <text x="245" y="86">لوحة التوزيع</text>
    <rect x="20" y="20" width="110" height="50" rx="8" fill="#fbf6e6" stroke="#8a6d1a" stroke-width="2"/>
    <text x="75" y="51">الشبكة</text>
    <rect x="20" y="105" width="110" height="50" rx="8" fill="#fbf6e6" stroke="#8a6d1a" stroke-width="2"/>
    <text x="75" y="136">الأحمال</text>
    <rect x="380" y="165" width="150" height="55" rx="8" fill="#fbf6e6" stroke="#8a6d1a" stroke-width="2"/>
    <text x="455" y="198">بطارية (اختيارية)</text>
    <line x1="590" y1="80" x2="536" y2="80" stroke="#141414" stroke-width="2" marker-end="url(#a)"/>
    <line x1="380" y1="80" x2="326" y2="80" stroke="#141414" stroke-width="2" marker-end="url(#a)"/>
    <line x1="170" y1="70" x2="136" y2="50" stroke="#141414" stroke-width="2" marker-end="url(#a)"/>
    <line x1="170" y1="95" x2="136" y2="120" stroke="#141414" stroke-width="2" marker-end="url(#a)"/>
    <line x1="455" y1="114" x2="455" y2="161" stroke="#141414" stroke-width="2" marker-end="url(#a)"/>
    <text x="563" y="70" font-size="13" fill="#555">تيار مستمر</text>
    <text x="353" y="70" font-size="13" fill="#555">تيار متردد</text>
  </g>
</svg>
<figcaption>شكل ١: مسار الطاقة في نظام كهروضوئي متصل بالشبكة (رسم توضيحي).</figcaption>
</figure>
<table><caption class="tcap">جدول ١: مكوّنات النظام الكهروضوئي ووظائفها (جدول توضيحي)</caption>
<tr><th>المكوّن</th><th>الوظيفة</th></tr>
<tr><td>الألواح الشمسية</td><td>تحويل ضوء الشمس إلى تيار كهربائي مستمر</td></tr>
<tr><td>العاكس</td><td>تحويل التيار المستمر إلى تيار متردد مناسب للأجهزة والشبكة</td></tr>
<tr><td>لوحة التوزيع</td><td>توزيع الكهرباء على الأحمال وربط النظام بالشبكة</td></tr>
<tr><td>العداد</td><td>قياس الطاقة المسحوبة من الشبكة والمُصدَّر إليها</td></tr>
<tr><td>البطارية</td><td>تخزين الفائض لاستخدامه بعد الغروب (مكوّن اختياري)</td></tr>
</table>
"""

POSTER = """
<body style="margin:0;background:#f4efe4;height:1414px">
<div style="box-sizing:border-box;height:100%;padding:90px 70px;border:14px solid #2f5d50;margin:22px;
            display:flex;flex-direction:column;justify-content:space-between;text-align:center">
  <div style="font-size:26px;letter-spacing:0;color:#2f5d50">مكتبة المدينة — ندوة مفتوحة</div>
  <div>
    <div style="font-family:Amiri,serif;font-weight:700;font-size:78px;line-height:1.5;color:#141414">الذكاء الاصطناعي<br>في المكتبات الرقمية</div>
    <div style="font-size:30px;line-height:1.8;color:#444;margin-top:28px">من البحث بالكلمة إلى البحث بالمعنى:<br>قراءة في تجارب المكتبات العربية</div>
  </div>
  <div style="font-size:28px;line-height:2;color:#222">الثلاثاء ٧:٠٠ مساءً · قاعة المحاضرات الرئيسية</div>
  <div style="font-size:17px;color:#777">ملصق توضيحي لأغراض الاختبار</div>
</div>
</body>
"""


def pdf():
    for s in SOURCES:
        f = RAW / f"{s['key']}.html"
        if not s.get('out') or not f.exists():
            continue
        body = f.read_text(encoding='utf-8')
        if s.get('extra') == 'energy':
            body = re.sub(r'<h2>', ENERGY_EXTRA + '<h2>', body, count=1)
        src = RAW / f"{s['key']}.page.html"
        src.write_text(page(s['h1'] if s.get('h1') else s['resolved'], HEAD(s) + body + note(s['site'])), encoding='utf-8')
        print_pdf(src, OUT / s['out'])
        print('pdf', s['out'])
    a, e = (RAW / 'riyadh-ar.html'), (RAW / 'riyadh-en.html')
    if a.exists() and e.exists():
        sa, se = SOURCES[13], SOURCES[14]
        body = (HEAD(sa) + a.read_text(encoding='utf-8') + note(WP) + '<hr>'
                + f"<div class='en' lang='en' dir='ltr'><h1>Riyadh</h1><p class='byline'>From Wikipedia — CC BY-SA</p>"
                + e.read_text(encoding='utf-8') + '<p class="note">Sample document for testing Maktaba.</p></div>')
        src = RAW / 'bilingual.page.html'
        src.write_text(page('الرياض — Riyadh', body), encoding='utf-8')
        print_pdf(src, OUT / BILINGUAL)
        print('pdf', BILINGUAL)
    src = RAW / 'poster.page.html'
    src.write_text('<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">' + POSTER, encoding='utf-8')
    shot_png(src, OUT / 'ملصق-ندوة-الذكاء-الاصطناعي.png')
    print('png poster')


# ---------------------------------------------------------------- office + text
class Blocks(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.blocks, self.cur, self.cell, self.row = [], None, None, None

    def handle_starttag(self, tag, attrs):
        if tag in ('h2', 'h3', 'p', 'li'):
            self.cur = [tag, '']
        elif tag == 'td' or tag == 'th':
            self.cell = ''
        elif tag == 'tr':
            self.row = []

    def handle_endtag(self, tag):
        if self.cur and tag == self.cur[0]:
            t = ' '.join(self.cur[1].split())
            if t:
                self.blocks.append((tag, t))
            self.cur = None
        elif tag in ('td', 'th') and self.cell is not None:
            if self.row is not None:
                self.row.append(' '.join(self.cell.split()))
            self.cell = None
        elif tag == 'tr' and self.row is not None:
            if any(self.row):
                self.blocks.append(('tr', self.row))
            self.row = None

    def handle_data(self, data):
        if self.cur:
            self.cur[1] += data
        elif self.cell is not None:
            self.cell += data


def blocks(key):
    b = Blocks()
    b.feed((RAW / f'{key}.html').read_text(encoding='utf-8'))
    return b.blocks


def sentences(text, limit):
    """First sentences of `text` up to `limit` chars (never cuts inside a sentence)."""
    out = ''
    for s in re.split(r'(?<=[.؟!])\s+', text):
        if out and len(out) + len(s) > limit:
            break
        out = (out + ' ' + s).strip()
    return out[:limit].rsplit(' ', 1)[0] if len(out) > limit else out


def office():
    from docx import Document
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement
    from docx.shared import Pt, RGBColor
    from pptx import Presentation
    from pptx.util import Emu, Pt as PPt
    from openpyxl import Workbook
    from openpyxl.styles import Font

    # ---- DOCX
    doc = Document()
    for st in ('Normal', 'Title', 'Heading 1', 'Heading 2'):
        style = doc.styles[st]
        style.font.name = 'Arial'
        rpr = style.element.get_or_add_rPr()
        rf = rpr.find('{http://schemas.openxmlformats.org/wordprocessingml/2006/main}rFonts')
        if rf is None:
            rf = OxmlElement('w:rFonts')
            rpr.append(rf)
        rf.set('{http://schemas.openxmlformats.org/wordprocessingml/2006/main}cs', 'Arial')

    def rtl(p):
        p.alignment = WD_ALIGN_PARAGRAPH.RIGHT
        p._p.get_or_add_pPr().append(OxmlElement('w:bidi'))
        return p

    def add(text, style=None, bold=False, size=None):
        p = rtl(doc.add_paragraph(style=style) if style else doc.add_paragraph())
        r = p.add_run(text)
        r._r.get_or_add_rPr().append(OxmlElement('w:rtl'))
        r.bold = bold
        if size:
            r.font.size = Pt(size)
        return p

    add('عبد العزيز آل سعود', bold=True, size=24)
    add(f'ملف تعريفي تجريبي — النص من ويكيبيديا (CC BY-SA)', size=11)
    add('نبذة', 'Heading 1')
    bl = blocks('abdulaziz')
    heads = [t for k, t in bl if k == 'h2'][:5]
    paras = [t for k, t in bl if k == 'p' and len(t) > 120]
    add(sentences(paras[0], 900))
    for para in paras[1:14]:
        add(sentences(para, 700))
    add('أبرز العناوين في المقال الأصلي', 'Heading 1')
    for h in heads:
        add('• ' + h)
    add('محطات رئيسية', 'Heading 1')
    table = doc.add_table(rows=1, cols=2)
    table.style = 'Light Grid Accent 1'
    for c, t in zip(table.rows[0].cells, ('السنة', 'الحدث')):
        c.text = t
    for y, ev in (('١٨٧٦', 'الميلاد في الرياض'), ('١٩٠٢', 'استرداد الرياض'), ('١٩٣٢', 'إعلان قيام المملكة العربية السعودية'),
                  ('١٩٥٣', 'الوفاة في الطائف')):
        cells = table.add_row().cells
        cells[0].text, cells[1].text = y, ev
    doc.save(OUT / 'عبد-العزيز-آل-سعود.docx')
    print('docx')

    # ---- PPTX
    prs = Presentation()
    prs.slide_width, prs.slide_height = Emu(12192000), Emu(6858000)
    blank = prs.slide_layouts[6]

    def slide(title, lines, big=False):
        s = prs.slides.add_slide(blank)
        tb = s.shapes.add_textbox(Emu(600000), Emu(400000), Emu(10992000), Emu(1200000 if not big else 2600000))
        p = tb.text_frame.paragraphs[0]
        p.text = title
        p.font.size = PPt(44 if big else 30)
        p.font.bold = True
        if lines:
            lb = s.shapes.add_textbox(Emu(700000), Emu(1500000), Emu(10792000), Emu(4800000))
            for i, ln in enumerate(lines):
                q = lb.text_frame.paragraphs[0] if i == 0 else lb.text_frame.add_paragraph()
                q.text = '• ' + ln
                q.font.size = PPt(20)
        return s

    gb = blocks('genai')
    gp = [t for k, t in gb if k == 'p' and len(t) > 150]
    gh = [t for k, t in gb if k == 'h2']
    slide('الذكاء الاصطناعي التوليدي', ['عرض تعريفي تجريبي — مادة العرض من ويكيبيديا (CC BY-SA)'], big=True)
    slide('ما هو الذكاء الاصطناعي التوليدي؟', [sentences(gp[0], 260), sentences(gp[1], 260)])
    used = 0
    for h in gh[:6]:
        idx = gb.index(('h2', h))
        nxt = [t for k, t in gb[idx + 1:] if k == 'p' and len(t) > 150][:2]
        if len(nxt) == 2:
            slide(h, [sentences(nxt[0], 240), sentences(nxt[1], 240)])
            used += 1
    slide('خلاصة', ['النص مأخوذ من مقال «ذكاء اصطناعي توليدي» في ويكيبيديا العربية.',
                    'يُستخدم هذا الملف لاختبار قراءة العروض التقديمية باللغة العربية.'])
    prs.save(OUT / 'عرض-الذكاء-الاصطناعي-التوليدي.pptx')
    print('pptx', used + 3, 'slides')

    # ---- XLSX (2022 census by region, parsed from the Wikipedia table)
    w = api('en.wikipedia.org', action='parse', page='Regions of Saudi Arabia', prop='wikitext', redirects=1)['parse']['wikitext']
    AR = {'Riyadh': 'الرياض', 'Makkah': 'مكة المكرمة', 'Mecca': 'مكة المكرمة', 'Eastern': 'الشرقية', 'Madinah': 'المدينة المنورة',
          'Medina': 'المدينة المنورة', "'Asir": 'عسير', 'Asir': 'عسير', 'Qassim': 'القصيم', 'Tabuk': 'تبوك', "Ha'il": 'حائل',
          'Najran': 'نجران', 'Jazan': 'جازان', 'Al-Bahah': 'الباحة', "Al-Jawf": 'الجوف', 'Northern Borders': 'الحدود الشمالية'}
    CAP = {'Riyadh': 'الرياض', 'Mecca': 'مكة المكرمة', 'Dammam': 'الدمام', 'Medina': 'المدينة المنورة', 'Abha': 'أبها',
           'Buraidah': 'بريدة', 'Tabuk': 'تبوك', "Ha'il": 'حائل', 'Najran': 'نجران', 'Jazan': 'جازان', 'Al-Bahah': 'الباحة',
           'Sakaka': 'سكاكا', 'Arar': 'عرعر'}
    rows = []
    for row in re.split(r'\n\|-', w):
        cells = [re.sub(r'^\|\s*', '', c).strip() for c in re.findall(r'^\| (.*)$', row, flags=re.M)]
        names = [re.sub(r'\[\[([^|\]]+)(\|[^\]]*)?\]\]', r'\1', c) for c in cells]
        if len(cells) >= 9 and re.fullmatch(r'[\d,]+', cells[6]) and names[1].endswith('Province'):
            first = names[1].replace(' Province', '').replace('The ', '')
            rows.append([AR.get(first, names[1]), names[1], CAP.get(names[3], names[3]), int(cells[6].replace(',', '')),
                         int(cells[7].replace(',', '')), float(cells[8])])
    wb = Workbook()
    ws = wb.active
    ws.title = 'المناطق'
    ws.sheet_view.rightToLeft = True
    ws.append(['تعداد السكان ٢٠٢٢ حسب المنطقة — الأرقام من جدول مقال "Regions of Saudi Arabia" في ويكيبيديا (بيانات الهيئة العامة للإحصاء)'])
    ws.append([])
    ws.append(['المنطقة', 'Province', 'العاصمة', 'عدد السكان (٢٠٢٢)', 'المساحة (كم²)', 'الكثافة (نسمة/كم²)'])
    for r in rows:
        ws.append(r)
    for c in ws[3]:
        c.font = Font(bold=True)
    for col, wd in zip('ABCDEF', (22, 26, 22, 20, 18, 22)):
        ws.column_dimensions[col].width = wd
    ws.append([])
    ws.append(['الإجمالي', '', '', sum(r[3] for r in rows), sum(r[4] for r in rows), round(sum(r[3] for r in rows) / sum(r[4] for r in rows), 2)])
    wb.save(OUT / 'سكان-المناطق-السعودية-2022.xlsx')
    print('xlsx rows', len(rows), 'total', sum(r[3] for r in rows))


GUIDE = """<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>دليل مكتبة السريع</title>
<style>
body{font-family:"IBM Plex Sans Arabic",sans-serif;max-width:760px;margin:40px auto;padding:0 24px;line-height:1.9;color:#141414;background:#fff}
h1{font-family:Amiri,serif;font-size:30px} h2{font-size:20px;margin-top:32px;border-bottom:1px solid #ddd;padding-bottom:4px}
table{border-collapse:collapse;width:100%;margin:16px 0} td,th{border:1px solid #bbb;padding:6px 10px;text-align:right}
code{font-family:monospace;background:#f4f4f4;padding:1px 5px;border-radius:4px;unicode-bidi:plaintext}
kbd{background:#eee;border:1px solid #ccc;border-radius:4px;padding:1px 6px}
</style></head><body>
<h1>دليل مكتبة السريع</h1>
<p>هذا دليل مختصر لاستخدام تطبيق <strong>مكتبة</strong>: مكتبة رقمية محلية تقرأ مستنداتك وتجيب عن أسئلتك بالعربية.</p>

<h2>١. إضافة المستندات</h2>
<p>أضف المستندات بإحدى ثلاث طرق:</p>
<ul>
<li><strong>السحب والإفلات:</strong> اسحب الملفات إلى نافذة المكتبة. الصيغ المدعومة: PDF وDOCX وPPTX وXLSX وHTML وMarkdown والصور.</li>
<li><strong>المجلد المراقَب:</strong> ضع الملفات في مجلد المكتبة على جهازك وسيكتشفها التطبيق تلقائيًا خلال دقيقة.</li>
<li><strong>ملاحظة سريعة:</strong> الصق نصًا مباشرة من صفحة «جديد»، أو أعطِ التطبيق رابط ملف.</li>
</ul>
<p>يمكنك نسخ المستند إلى أكثر من مجموعة، ويمكن للمجموعة أن تُشارَك مع أعضاء آخرين بصلاحية «قارئ» أو «محرر».</p>

<h2>٢. البحث</h2>
<p>اكتب سؤالك بلغتك الطبيعية. يجمع البحث بين ثلاثة نماذج تضمين مع المطابقة اللفظية، ثم يعيد ترتيب النتائج بموديل مُعاد الترتيب.</p>
<table>
<tr><th>أكتب</th><th>النتيجة</th></tr>
<tr><td><code>تعريف العصبية عند ابن خلدون</code></td><td>مقاطع تتحدث عن مفهوم العصبية</td></tr>
<tr><td><code>"أي ظلم" (مع علامات التنصيص)</code></td><td>مطابقة حرفية للعبارة كما هي</td></tr>
<tr><td><code>الرياض population</code></td><td>يبحث في المستندات العربية والإنجليزية معًا</td></tr>
</table>
<table>
<tr><th>الاختصار</th><th>الوظيفة</th></tr>
<tr><td><kbd>/</kbd></td><td>الانتقال إلى حقل البحث</td></tr>
<tr><td><kbd>Enter</kbd></td><td>فتح أول نتيجة</td></tr>
<tr><td><kbd>Esc</kbd></td><td>إغلاق اللوحة الحالية</td></tr>
</table>

<h2>٣. السؤال والتقارير</h2>
<p>من صفحة «اسأل» اكتب سؤالك؛ يجيب المساعد بخطوات معتمدًا على البحث في مكتبتك، ويُرفق كل Claim بمرجع <code>[١]</code> يفتح المقطع الأصلي. إذا لم يجد دليلًا في مكتبتك قال ذلك صراحة.</p>
<p>من قائمة «تقارير» اختر موضوعًا ومدى، وسيتولى التطبيق توليد تقرير منظم إلى أقسام قابلة للتصدير بصيغة Markdown أو HTML.</p>

<h2>٤. شبكة المعرفة</h2>
<p>تُظهر صفحة «الشبكة» كيف ترتبط المستندات: تشابهًا في المضمون، أو اقتباسًا، أو ذكرًا لشخصيات ومؤسسات وأماكن مشتركة. اختر مستندًا لتشاهد روابطه ثم انقر على رابط للانتقال إلى موضع الاقتباس.</p>

<h2>٥. للوكلاء البرمجيين (MCP)</h2>
<p>يفضل الوكلاء استخدام خادم <code>MCP</code> بـStreamable HTTP. أنشئ مفتاح واجهة برمجة من صفحة الإعدادات ثم:</p>
<pre style="direction:ltr;text-align:left;background:#f6f6f6;padding:12px;border-radius:6px;unicode-bidi:plaintext">{
  "mcpServers": {
    "maktaba": {
      "type": "http",
      "url": "http://127.0.0.1:8791/mcp",
      "headers": { "Authorization": "Bearer &lt;مفتاح الواجهة&gt;" }
    }
  }
}</pre>
<p>من أهم الأدوات المتاحة: <code>search_library</code> للبحث، و<code>read_document</code> لقراءة مستند، و<code>ask_library</code> لطرح سؤال، و<code>list_collections</code> و<code>list_documents</code> للاستكشاف.</p>
</body></html>
"""

NOTES = """# ملاحظات قراءة: مقدمة ابن خلدون

> ملاحظات شخصية تجريبية — ليست نص ابن خلدون. النص نفسه موجود في ملف «مقدمة ابن خلدون - الجغرافيا.pdf».

## السياق

كتب ابن خلدون المقدمة سنة 779هـ (1377م) وهو معتزل في **قلعة ابن سلامة** بالجزائر، وجعلها مدخلًا لكتابه «كتاب العبر». جاء في التراجم أنه وُلد في تونس سنة 732هـ (1332م) وتوفي في القاهرة سنة 808هـ (1406م).

## أفكار دونت عنها

- **علم العمران البشري:** ابن خلدون يقدّم علمًا جديدًا يدرس الاجتماع الإنساني وما يعرض له من أحوال: التوحش والتأنس والعصائب وأنواع الدول.
- **العصبية:** رابطة التضامن التي تجمع الجماعة، وهي وقود قيام الدولة؛ ويضعف أثرها كلما نعمت الدولة وأوت الاسترخاء.
- **البداوة والحضارة:** يقارن بين أهل البداوة وأهل الحضارة في الشدة والنهضة والمعاش.
- **دورة الدولة:** يميل إلى أن عمر الدولة الطبيعي لا يعدو ثلاثة أجيال، وكل جيل له طبيعته في الشدة أو الملك والكمال أو الاستهلاك والتخلف.

## أسئلة للمراجعة

1. كيف يفسّر ابن خلدون نشأة العمران والقرى والمدن؟
2. ما علاقة الكسب بالصنائع والمكاسب عند ابن خلدون؟
3. هل تصدق قاعدة «الظلم مؤذن بخراب العمران» على الدولة الحديثة؟

## روابط

- [مقدمة ابن خلدون على ويكي مصدر](https://ar.wikisource.org/wiki/%D9%85%D9%82%D8%AF%D9%85%D8%A9_%D8%A7%D8%A8%D9%86_%D8%AE%D9%84%D8%AF%D9%88%D9%86)
- [صفحة ابن خلدون في ويكيبيديا](https://ar.wikipedia.org/wiki/%D8%A7%D8%A8%D9%86_%D8%AE%D9%84%D8%AF%D9%88%D9%86)

| المصطلح | المعنى باختصار |
| --- | --- |
| العصبية | رابطة التضامن بين أبناء الجماعة |
| العمران | الاجتماع الإنساني وما يعرض له من أحوال |
| الخلافة | نيابة صاحب الشرع في حفظ الدين وسياسة الدنيا |
"""


def texts():
    (OUT / 'دليل-مكتبة-السريع.html').write_text(GUIDE, encoding='utf-8')
    (OUT / 'ملاحظات-قراءة-ابن-خلدون.md').write_text(NOTES, encoding='utf-8')
    picks = [('ibn-khaldun', 'مقدمة ابن خلدون'), ('kalila', 'كليلة ودمنة'), ('hariri', 'المقامة الإسكندرية'),
             ('risala', 'الفكاهة في شعر المتنبي'), ('udhr', 'الإعلان العالمي لحقوق الإنسان'),
             ('forum', 'البرنامج التنفيذي لمنتدى التعاون الصيني العربي')]
    lines = ['مقتطفات مختارة من نصوص المكتبة', '(نصوص مأخوذة حرفيًا من مصادرها — لأغراض تجربة البحث)', '']
    n = 0
    for key, label in picks:
        paras = [t for k, t in blocks(key) if k == 'p' and len(t) > 200]
        random.Random(7).shuffle(paras)
        for p in paras[:2]:
            n += 1
            ind = '٠١٢٣٤٥٦٧٨٩'
            num = ''.join(ind[int(c)] for c in str(n))
            lines += [f'{num}. {sentences(p, 300)}', f'   — {label}', '']
    (OUT / 'مقتطفات-مختارة.txt').write_text('\n'.join(lines), encoding='utf-8')
    print('texts', n, 'excerpts')


def scan():
    import pymupdf
    from PIL import Image, ImageEnhance
    src = OUT / 'كليلة-ودمنة-باب-الفحص-عن-أمر-دمنة.pdf'
    png = HERE / 'kalila-p2.png'
    subprocess.run(['pdftoppm', '-r', '160', '-f', '2', '-l', '2', '-gray', '-png', str(src), str(png.with_suffix(''))], check=True)
    made = png.with_name('kalila-p2-2.png')
    if not made.exists():
        made = png.with_name('kalila-p2-02.png')
    im = Image.open(made).convert('L')
    im = im.rotate(0.6, resample=Image.BICUBIC, fillcolor=250, expand=False)
    im = ImageEnhance.Contrast(im).enhance(0.92)
    px = im.load()
    rnd = random.Random(3)
    w, h = im.size
    for _ in range(w * h // 90):
        x, y = rnd.randrange(w), rnd.randrange(h)
        v = px[x, y]
        px[x, y] = max(0, min(255, v + rnd.randint(-38, 38)))
    im.convert('RGB').save(OUT / 'صفحة-ممسوحة-ضوئيا.pdf', 'PDF', resolution=160.0)
    for f in (png, made):
        f.unlink(missing_ok=True)
    print('scanned pdf', im.size)


def check():
    import pymupdf
    print(f"{'file':58} {'pages':>5} {'chars':>7}")
    for f in sorted(OUT.iterdir()):
        if f.suffix.lower() != '.pdf':
            continue
        d = pymupdf.open(f)
        chars = sum(len(p.get_text().strip()) for p in d)
        print(f"{f.name[:58]:58} {len(d):5} {chars:7}")


if __name__ == '__main__':
    RAW.mkdir(parents=True, exist_ok=True)
    for stage in sys.argv[1:]:
        if stage not in ('fetch', 'all') and stage in globals():
            load_meta()
        globals()[stage]()
