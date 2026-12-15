#!/usr/bin/env python3
"""Regenerate samples/README.md from the SOURCES table in build.py (source, author, licence per file).

Run:  ~/.sandbox/venvs/maktaba-samples/bin/python samples/_build/manifest.py
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.argv = sys.argv[:1]
_src = open(os.path.join(HERE, 'build.py'), encoding='utf-8').read().split("if __name__ == '__main__':")[0]
_ns = {'__file__': os.path.join(HERE, 'build.py'), '__name__': 'mkbuild'}
exec(compile(_src, 'build.py', 'exec'), _ns)
SOURCES, OUT, RAW = _ns['SOURCES'], _ns['OUT'], _ns['RAW']

_meta_file = RAW / '_meta.json'
meta = json.loads(_meta_file.read_text(encoding='utf-8')) if _meta_file.exists() else {}

LICENCE = {
    'ar.wikipedia.org': 'CC BY-SA 4.0',
    'en.wikipedia.org': 'CC BY-SA 4.0',
    'ar.wikisource.org': 'نص حر (ملكية عامة غالبًا — راجع صفحة النص)',
}
SITE_NAME = {'ar.wikipedia.org': 'ويكيبيديا العربية', 'en.wikipedia.org': 'Wikipedia (en)',
             'ar.wikisource.org': 'ويكي مصدر'}
# Files that are built from several sources or carry no source text.
DERIVED = {
    'ملخص ثنائي اللغة - الرياض.pdf': ('ملخص ثنائي اللغة — الرياض', 'ملخص عربي/إنجليزي وجهًا لوجه من مقالي الرياض'),
    'مقتطفات-مختارة.txt': ('مقتطفات مختارة', '12 مقتطفًا قصيرًا من المصادر أدناه'),
    'ملاحظات-قراءة-ابن-خلدون.md': ('ملاحظات قراءة', 'ملاحظات قراءة حرّة كتبها «قارئ» حول مقدمة ابن خلدون'),
    'دليل-مكتبة-السريع.html': ('دليل مكتبة السريع', 'صفحة استخدام مصغّرة مكتوبة لهذه العينات'),
    'ملصق-ندوة-الذكاء-الاصطناعي.png': ('ملصق ندوة الذكاء الاصطناعي', 'ملصق مصغّر مولّد برمجيًا لهذه العينات'),
    'صفحة-ممسوحة-ضوئيا.pdf': ('صفحة ممسوحة ضوئيًا (محاكاة مسح)', 'المقامة الإسكندرية للحريري بعد تنقيطها — صورة بلا طبقة نصية'),
    'عبد-العزيز-آل-سعود.docx': ('عبد العزيز آل سعود', 'مقال ويكيبيديا العربية مُعاد تنسيقه كملف Word'),
    'عرض-الذكاء-الاصطناعي-التوليدي.pptx': ('عرض: الذكاء الاصطناعي التوليدي', '5 شرائح من مقال ويكيبيديا العربية'),
    'سكان-المناطق-السعودية-2022.xlsx': ('سكان المناطق السعودية 2022', 'جدول بيانات من مقال الرياض (Wikipedia)'),
}

rows, feed = [], []
for s in SOURCES:
    title = meta.get(s['key']) or s['title']
    link = f"https://{s['site']}/wiki/{title.replace(' ', '_')}"
    if s.get('out'):
        rows.append((s['out'], title, s.get('by', ''), SITE_NAME[s['site']], link, LICENCE[s['site']]))
    else:  # no file of its own: its text feeds the derived files below
        feed.append((s['key'], title, s.get('by', '—'), SITE_NAME[s['site']], link, LICENCE[s['site']]))
for f, (title, note) in DERIVED.items():
    rows.append((f, title, '—', note, '', ''))

present = {r[0]: r for r in rows}
files = sorted(f for f in os.listdir(OUT) if os.path.isfile(os.path.join(OUT, f)) and not f.startswith('.') and f != 'README.md')
missing = sorted(set(present) - set(files))
unknown = sorted(set(files) - set(present))

L = ['# عينات مكتبة', '',
     'مستندات عربية للاختبار المحلي فقط. **لا بيانات مستخدم** — كل نص مأخوذ من مصادر علنية، وملفات '
     'Office/الصور/الصفحة الممسوحة مبنية على تلك النصوص.', '',
     f'{len(files)} ملفًا: 15 PDF (منها صفحة واحدة بلا طبقة نصية لمحاكاة المسح الضوئي)، وDOCX وPPTX وXLSX وTXT وMD وHTML وPNG.', '',
     '## المصادر والتراخيص', '',
     '| الملف | العنوان | المؤلف | المصدر | الرابط | الترخيص |', '|---|---|---|---|---|---|']
for r in rows:
    link = f'[الأصل]({r[4]})' if r[4] else '—'
    L.append(f'| `{r[0]}` | {r[1].replace("|", "/")} | {r[2] or "—"} | {r[3]} | {link} | {r[5] or "مشتق"} |')

L += ['', 'نصوص ويكيبيديا مرخّصة CC BY-SA 4.0 (مساهمو ويكيبيديا) — عند إعادة النشر يجب النسب والمشاركة بالترخيص نفسه. '
      'نصوص ويكي مصدر حرة؛ راجع صفحة كل نص لترخيصه الدقيق.']
if feed:
    L += ['', '## مصادر تُغذّي الملفات المشتقة (بلا ملف خاص بها)', '',
          '| المعرّف | العنوان | المؤلف | المصدر | الرابط | الترخيص |', '|---|---|---|---|---|---|']
    L += [f'| `{k}` | {t.replace("|", "/")} | {b} | {sn} | [الأصل]({lk}) | {lic} |' for k, t, b, sn, lk, lic in feed]
L += ['',
      '## إعادة البناء', '', '```sh',
      'P=~/.sandbox/venvs/maktaba-samples/bin/python',
      '$P samples/_build/build.py all      # fetch → pdf → office → texts → scan → check',
      '$P samples/_build/manifest.py      # يُعيد توليد هذا الملف',
      '```', '',
      'يحتاج: google-chrome، pdftoppm، وحزم python-docx / python-pptx / openpyxl / Pillow في ذلك الـvenv.', '',
      '## ملاحظات للاختبار', '',
      '- **صيغ**: PDF نصي، PDF ممسوح (يحتاج OCR)، Word، PowerPoint، Excel، نص، Markdown، HTML، صورة.',
      '- **أنماط نصية**: نثر حديث (ويكيبيديا)، نثر كلاسيكي مشكول بالكامل (الحريري)، شعر (عنترة، لامية العجم)، '
      'قوائم تعريفية (كليلة ودمنة، ميكانيكا الكم)، جداول (السكان)، ثنائي اللغة (ملخص الرياض).',
      '- **الاستخدام**: انسخ الملفات إلى مجلد الإلقاء `~/Documents/مكتبة` (أو شغّل `scripts/seed_demo.sh`).', '']
if missing:
    L += [f'غير موجود على القرص ({len(missing)}): ' + '، '.join(f'`{m}`' for m in missing), '']
if unknown:
    L += [f'ملفات غير موثّقة في build.py ({len(unknown)}): ' + '، '.join(f'`{u}`' for u in unknown), '']

out = os.path.join(OUT, 'README.md')
with open(out, 'w', encoding='utf-8') as fh:
    fh.write('\n'.join(L))
print(f'wrote {out}  files={len(files)} rows={len(rows)} missing={len(missing)} unknown={len(unknown)}')
