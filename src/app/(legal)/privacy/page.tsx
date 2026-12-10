import type { Metadata } from "next";

export const metadata: Metadata = { title: "Privacy Policy · VIRAL OS" };

export default function PrivacyPage() {
  return (
    <article>
      <h1>Privacy Policy</h1>
      <p>Last updated: December 10, 2026</p>
      <p>This policy explains what VIRAL OS collects, why, and the choices you have.</p>

      <h2>What we collect</h2>
      <ul>
        <li><strong className="text-fg">Account information:</strong> your email address, display name and preferences such as your timezone.</li>
        <li><strong className="text-fg">Content you upload:</strong> videos, images, captions, titles and thumbnails you add to plan or publish posts.</li>
        <li><strong className="text-fg">Connected account data:</strong> when you connect YouTube, TikTok or Instagram, we receive the data covered by the permissions you approve on that platform.</li>
      </ul>

      <h2>Data from TikTok</h2>
      <p>If you connect a TikTok account, VIRAL OS requests these permissions and uses them only as described:</p>
      <ul>
        <li><strong className="text-fg">user.info.basic:</strong> your open ID, display name and avatar, to show which account is connected.</li>
        <li><strong className="text-fg">user.info.stats:</strong> follower, following, like and video counts, shown in your analytics.</li>
        <li><strong className="text-fg">video.list:</strong> your public videos and their view, like, comment and share counts, shown in your analytics.</li>
        <li><strong className="text-fg">video.upload</strong> and <strong className="text-fg">video.publish:</strong> to upload and post the videos you choose to publish, with the caption and privacy settings you pick.</li>
      </ul>
      <p>We do not sell TikTok data, use it for advertising, or share it with other users.</p>

      <h2>Data from YouTube and Instagram</h2>
      <p>For YouTube we use the YouTube Data API and YouTube Analytics API to read your channel, video and analytics data and to upload videos you choose to publish. VIRAL OS’s use of YouTube data follows the <a className="text-violet-soft underline" href="https://policies.google.com/privacy">Google Privacy Policy</a> and the <a className="text-violet-soft underline" href="https://www.youtube.com/t/terms">YouTube Terms of Service</a>. For Instagram we read your professional account profile, media and insights, and publish the media you choose.</p>

      <h2>How we use data</h2>
      <ul>
        <li>To publish and schedule your posts to the accounts you select.</li>
        <li>To show your analytics, performance trends and recommendations.</li>
        <li>To run AI features you use; the relevant text is sent to our AI provider to produce a response.</li>
        <li>To keep the service secure and fix problems.</li>
      </ul>

      <h2>Storage and security</h2>
      <p>Platform access tokens are encrypted at rest. Data is stored with our hosting and database providers and is only accessible to your account. Media files are kept in private storage.</p>

      <h2>Retention and deletion</h2>
      <p>Disconnecting an account in Settings → Connections deletes its stored tokens and revokes access where the platform allows it. You can also revoke access in TikTok, Google or Instagram settings at any time. To delete your account and its data, contact us through the Help page inside VIRAL OS.</p>

      <h2>Sharing</h2>
      <p>We share data only with service providers that run VIRAL OS for us (hosting, database, storage and AI processing), with the platforms you publish to, or when required by law.</p>

      <h2>Changes</h2>
      <p>We will update this page when our practices change and change the date above.</p>

      <h2>Contact</h2>
      <p>Privacy questions can be sent through the Help page inside VIRAL OS.</p>
    </article>
  );
}
