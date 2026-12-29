// Launch switch for Brownie. While false, only admins and the App Review demo account see the
// Brownie card (and so only they can turn it on); the runner and /api/brownie work for anyone who
// has it enabled. Flip to true on launch day, together with the Pro price change.
export const BROWNIE_LIVE = true; // launched 2026-12-29 with iOS 1.4 and the $5.99 Pro price

// The demo account handed to App Review (App Store Connect → App Review Information). It sees
// Brownie before launch and can use it without buying Pro, so the reviewer can try the feature
// the photo-library permission is for.
const REVIEW_EMAILS = ["slstudio8495@gmail.com"];

export function isReviewAccount(email: string | null | undefined): boolean {
  return !!email && REVIEW_EMAILS.includes(email.toLowerCase());
}
