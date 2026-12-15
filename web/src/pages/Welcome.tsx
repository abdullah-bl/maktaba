/* /welcome — signed-out entrance (UI_SPEC §6.1): one plain statement, the real result
 * UI as a live fragment, and the sign-in / first-account form. */
import { useEffect, useState, type FormEvent } from "react";
import { accountStatus, signIn, signUp } from "../lib/api";
import { errorText } from "../lib/format";
import { Button, Highlighted, Icon, Notice } from "../components/ui";

const SAMPLE = [
  {
    ref: "R1", title: "ملخص ثنائي اللغة — الرياض", meta: "PDF · ص 1",
    text: "الرياض هي عاصمة المملكة العربية السعودية، وأكبر مدنها، وثالث أكبر عاصمة عربية من حيث عدد السكان.",
    marks: ["عاصمة", "السعودية"],
  },
  {
    ref: "R2", title: "عبد العزيز آل سعود", meta: "Word · ص 3",
    text: "أمر عبد العزيز بتحصين الرياض، وتمكن بمساعدة أهلها من بناء سور حصين للعاصمة.",
    marks: ["للعاصمة"],
  },
];

const rangesOf = (text: string, words: string[]) =>
  words.map((w) => [text.indexOf(w), text.indexOf(w) + w.length] as [number, number]).filter(([a]) => a >= 0);

export function Welcome({ offline }: { offline: boolean }) {
  const [status, setStatus] = useState<{ ownerExists: boolean; signUpOpen: boolean } | null>(null);
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [form, setForm] = useState({ name: "", email: "", password: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    document.title = "مكتبة — ابحث في مستنداتك واسألها";
    accountStatus().then((s) => {
      setStatus(s);
      if (!s.ownerExists) setMode("signup");
    }, () => setStatus(null));
  }, []);

  const firstAccount = status ? !status.ownerExists : false;
  const canSignUp = status ? status.signUpOpen : false;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === "signup") await signUp(form.name, form.email, form.password);
      else await signIn(form.email, form.password);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="welcome">
      <header className="welcome-top">
        <span className="brand">مكتبة</span>
      </header>
      <section className="welcome-hero">
        <div className="welcome-copy">
          <h1>مكتبة واحدة لمستنداتك. ابحث فيها واسألها بالعربية.</h1>
          <p className="welcome-lede">
            أضف ملفات PDF وWord والصفحات والملاحظات، ثم ابحث بالمعنى لا بالكلمة وحدها، واحصل على إجابات وتقارير
            تشير كل جملة فيها إلى مصدرها.
          </p>
          <p className="welcome-fact">
            <Icon name="check" /> يعمل كله على هذا الجهاز: التحليل والفهرسة ونماذج اللغة.
          </p>
        </div>
        <div className="app-frame" aria-label="مثال من نتائج البحث">
          <div className="app-frame-bar">
            <Icon name="search" />
            <span>عاصمة السعودية</span>
          </div>
          <p className="app-frame-meta">نتيجتان في مستندين · 312 ملّي · نموذجان</p>
          {SAMPLE.map((s) => (
            <article key={s.ref} className="hit hit-static">
              <header className="hit-head">
                <strong>{s.title}</strong>
                <span className="muted">{s.meta}</span>
                <span className="ref-badge">{s.ref}</span>
              </header>
              <p className="hit-snippet"><Highlighted text={s.text} ranges={rangesOf(s.text, s.marks)} /></p>
            </article>
          ))}
        </div>
      </section>

      <section className="welcome-auth" aria-labelledby="auth-title">
        <form className="auth-card" onSubmit={submit}>
          <h2 id="auth-title">{mode === "signup" ? (firstAccount ? "إنشاء الحساب الأول" : "إنشاء حساب") : "تسجيل الدخول"}</h2>
          {firstAccount && <p className="muted">أول حساب يصبح مالك المكتبة ويتحكم في إعداداتها.</p>}
          {offline && <Notice tone="warn">تعذّر الوصول إلى الخادم. تحقق من أنه يعمل ثم أعد تحميل الصفحة.</Notice>}
          {mode === "signup" && (
            <label className="field">
              <span>الاسم</span>
              <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} autoComplete="name" required />
            </label>
          )}
          <label className="field">
            <span>البريد الإلكتروني</span>
            <input type="email" dir="ltr" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} autoComplete="email" required />
          </label>
          <label className="field">
            <span>كلمة المرور</span>
            <input type="password" dir="ltr" minLength={8} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete={mode === "signup" ? "new-password" : "current-password"} required />
          </label>
          {error && <p className="form-error" role="alert">{error}</p>}
          <Button type="submit" variant="primary" busy={busy}>
            {mode === "signup" ? "أنشئ الحساب" : "ادخل"}
          </Button>
          {!firstAccount && canSignUp && (
            <button type="button" className="link-btn" onClick={() => setMode(mode === "signin" ? "signup" : "signin")}>
              {mode === "signin" ? "ليس لديك حساب؟ أنشئ حسابًا" : "لديك حساب؟ سجّل الدخول"}
            </button>
          )}
        </form>
        <ol className="steps-strip" aria-label="كيف تعمل">
          <li><span>1</span><strong>أضف</strong> ملفات أو روابط أو ملاحظات، أو اربط مجلدًا يراقبه التطبيق.</li>
          <li><span>2</span><strong>ابحث</strong> بالعربية أو الإنجليزية، وتظهر المقاطع مظللة في سياقها.</li>
          <li><span>3</span><strong>اسأل</strong> واحصل على إجابة تشير كل جملة فيها إلى مقطعها.</li>
        </ol>
      </section>
    </div>
  );
}
