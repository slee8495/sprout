import { autoPostToken } from "@/lib/autoPostToken";

// Admin-only for now: the token the Mac auto-post loop (automation/auto_post) uses to post today's
// photos as this user. Anyone holding it can post as you, so it stays tucked inside <details>.
export function AutoPostCard({ userId }: { userId: number }) {
  return (
    <section className="flex flex-col gap-2 rounded-3xl border border-brand-200/70 bg-white p-4 dark:border-brand-800/50 dark:bg-zinc-900">
      <h2 className="font-heading text-sm font-semibold text-brand-800 dark:text-brand-200">Daily auto-post</h2>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        Token for the Mac loop that posts today&apos;s best photos with hashtags.
      </p>
      <details className="text-xs">
        <summary className="cursor-pointer text-brand-700 dark:text-brand-300">Show token</summary>
        <code className="mt-2 block select-all break-all rounded-xl bg-brand-50 p-2 font-mono dark:bg-zinc-800">
          {autoPostToken(userId)}
        </code>
      </details>
    </section>
  );
}
