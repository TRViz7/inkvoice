import { type FormEvent, useMemo, useState } from "react";
import { AlertCircle, LogIn, Workflow } from "lucide-react";
import { api } from "../api.js";
import { getPreferredLocale, t } from "../i18n.js";

function readNextPath(search: string) {
  const next = new URLSearchParams(search).get("next");
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/login")) return "/";
  return next;
}

export function LoginPage() {
  const locale = getPreferredLocale();
  const nextPath = useMemo(() => readNextPath(window.location.search), []);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const normalizedUsername = username.trim();
    if (!normalizedUsername || !password) {
      setError(t(locale, "loginMissingFields"));
      return;
    }

    setError(null);
    setIsSubmitting(true);
    try {
      await api.login({ username: normalizedUsername, password });
      localStorage.setItem("inkvoice.user", normalizedUsername);
      window.location.assign(nextPath);
    } catch {
      setError(t(locale, "loginFailed"));
      setIsSubmitting(false);
    }
  }

  return (
    <main className="login-page">
      <section className="login-shell" aria-labelledby="login-title">
        <div className="login-brand">
          <div className="brand-mark" aria-hidden="true">
            <Workflow size={18} />
          </div>
          <div>
            <span>{t(locale, "appSubtitle")}</span>
            <h1 id="login-title">{t(locale, "loginTitle")}</h1>
            <p>{t(locale, "loginSubtitle")}</p>
          </div>
        </div>

        <form className="login-form" onSubmit={handleSubmit}>
          <label className="login-field">
            <span>{t(locale, "loginUsername")}</span>
            <input
              className="input"
              type="text"
              name="username"
              autoComplete="username"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              disabled={isSubmitting}
              aria-invalid={Boolean(error && !username.trim())}
            />
          </label>

          <label className="login-field">
            <span>{t(locale, "loginPassword")}</span>
            <input
              className="input"
              type="password"
              name="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={isSubmitting}
              aria-invalid={Boolean(error && !password)}
            />
          </label>

          {error ? (
            <div className="login-error" role="alert">
              <AlertCircle size={16} />
              <span>{error}</span>
            </div>
          ) : null}

          <button className="btn primary login-submit" type="submit" disabled={isSubmitting}>
            <LogIn size={16} />
            {isSubmitting ? t(locale, "loginSubmitting") : t(locale, "loginSubmit")}
          </button>
        </form>
      </section>
    </main>
  );
}
