import type { Metadata } from "next";

export const metadata: Metadata = { title: "Terms of Service · VIRAL OS" };

export default function TermsPage() {
  return (
    <article>
      <h1>Terms of Service</h1>
      <p>Last updated: December 10, 2026</p>
      <p>These terms govern your use of VIRAL OS (“the service”), a creator analytics and social publishing tool for YouTube, TikTok and Instagram. By creating an account or using the service you agree to them.</p>

      <h2>The service</h2>
      <p>VIRAL OS lets you connect your own YouTube, TikTok and Instagram accounts, publish or schedule your content to them, and see analytics the platforms make available through their official APIs. It also offers AI-assisted research, scripting and editing tools.</p>

      <h2>Your account</h2>
      <ul>
        <li>You must give accurate sign-up information and keep your password secure.</li>
        <li>You are responsible for activity under your account.</li>
        <li>You may only connect social accounts you own or are authorised to manage.</li>
      </ul>

      <h2>Connected platforms</h2>
      <p>When you connect a YouTube, TikTok or Instagram account, you authorise VIRAL OS to act for you within the permissions you grant on that platform’s own consent screen. Your use of each platform remains subject to that platform’s terms, including the <a className="text-violet-soft underline" href="https://www.tiktok.com/legal/terms-of-service">TikTok Terms of Service</a>, <a className="text-violet-soft underline" href="https://www.youtube.com/t/terms">YouTube Terms of Service</a> and <a className="text-violet-soft underline" href="https://help.instagram.com/581066165581870">Instagram Terms of Use</a>. You can disconnect an account at any time in Settings → Connections, or revoke access in the platform’s own settings.</p>

      <h2>Your content</h2>
      <p>You keep all rights to the content you upload or publish. You grant VIRAL OS only the permission needed to store, process and send that content to the platforms you choose. Content is published only when you choose to publish or schedule it. You are responsible for making sure you have the rights to what you publish and that it follows each platform’s rules.</p>

      <h2>Acceptable use</h2>
      <ul>
        <li>No unlawful, infringing, deceptive or harmful content.</li>
        <li>No spam, artificial engagement or attempts to manipulate platform metrics.</li>
        <li>No attempts to access other users’ data, disrupt the service or get around its limits.</li>
      </ul>

      <h2>AI features</h2>
      <p>AI suggestions can be wrong. Review AI-generated text, titles and edits before you publish them.</p>

      <h2>Availability and changes</h2>
      <p>The service is provided “as is”. Features may change, and platform APIs can change or limit what the service can do. We may update these terms; continued use after an update means you accept it.</p>

      <h2>Termination</h2>
      <p>You can stop using the service and delete your connections at any time. We may suspend accounts that break these terms.</p>

      <h2>Limitation of liability</h2>
      <p>To the extent the law allows, VIRAL OS is not liable for indirect or consequential losses, or for actions taken by third-party platforms.</p>

      <h2>Contact</h2>
      <p>Questions about these terms can be sent through the Help page inside VIRAL OS.</p>
    </article>
  );
}
