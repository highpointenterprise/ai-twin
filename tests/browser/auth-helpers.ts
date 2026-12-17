import assert from "node:assert/strict";
import type { Page } from "playwright";
import type { authFixture } from "../auth-fixture";
export async function finishSignup(page: Page, base: string, fixture: Awaited<ReturnType<typeof authFixture>>, password: string) {
  await page.getByRole("heading", { name: "Verify your email" }).waitFor();
  const mail = fixture.mail.at(-1)!;
  assert.equal(mail.action, "code");
  await page.getByLabel("Verification code", { exact: true }).fill(mail.token);
  await page.getByRole("button", { name: "Verify email", exact: true }).click();
  await page.waitForURL(`${base}/dashboard`);
}
