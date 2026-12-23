/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { $ } from "./dom.js";
import { isZeroQuotaPlan } from "../../agent/modules/billingBanner.js";
import { ownServerFetch } from "../../agent/modules/ownServerFetch.js";

// Update subscription status display
// NOTE: Cancellation and downgrade are now shown in the reset label (updateQuotaDisplay)
// This function is kept for backwards compatibility but subscription-status element is always hidden
function updateSubscriptionStatusDisplay(data) {
  const statusEl = $("subscription-status");
  if (!statusEl) {
    return;
  }
  
  // Always hide - cancellation/downgrade now shown in reset label
  statusEl.style.display = "none";
  statusEl.textContent = "";
}

// Update plan status display
export function updatePlanStatusDisplay(data) {
  const planStatusLabel = $("plan-status-label");
  const upgradeBtn = $("upgrade-to-pro-btn");

  // Also update subscription status
  updateSubscriptionStatusDisplay(data);

  if (!planStatusLabel) return;

  if (!data || !data.logged_in) {
    planStatusLabel.textContent = "Plan: Not logged in";
    planStatusLabel.className = "";
    if (upgradeBtn) upgradeBtn.style.display = "none";
    return;
  }

  if (!data.has_subscription) {
    planStatusLabel.textContent = "Plan: No subscription";
    planStatusLabel.className = "";
    if (upgradeBtn) upgradeBtn.style.display = "none";
    return;
  }

  const planTier = data.plan_tier || "Unknown";
  const isTrialing = data.trial?.is_trial || data.subscription_status === "trialing";
  // The tier string can itself be "Trial" (server-granted signup trial), in
  // which case the suffix would render "Plan: TabMail Trial (Trial)". Only add
  // it when the tier does not already name the trial (card trials sit on a
  // Basic/Pro tier and still need it).
  const trialSuffix = isTrialing && planTier !== "Trial" ? " (Trial)" : "";

  planStatusLabel.textContent = `Plan: TabMail ${planTier}${trialSuffix}`;

  // Apply styling based on plan
  if (planTier.toLowerCase() === "pro") {
    planStatusLabel.className = "plan-pro";
  } else if (planTier.toLowerCase() === "basic") {
    planStatusLabel.className = "plan-basic";
  } else {
    planStatusLabel.className = "";
  }

  // Show upgrade button if on Basic plan
  if (upgradeBtn) {
    if (planTier.toLowerCase() === "basic") {
      upgradeBtn.style.display = "inline-block";
    } else {
      upgradeBtn.style.display = "none";
    }
  }

  console.log(`[Config] Plan status updated: ${planTier}${trialSuffix}`);
}

/** No usage to show, only `text`: nothing of a plan shown before stays. */
function showNoUsage(progressBar, label, text) {
  progressBar.style.display = "";
  progressBar.value = 0;
  label.textContent = text;
  label.style.color = "";
  const resetLabel = $("usage-reset");
  if (resetLabel) resetLabel.textContent = "";
}

/** The plan could not be read: signed out, or our server could not be reached. */
async function showNotChecked(progressBar, label) {
  const { getSession, noTokenText } = await import("../../agent/modules/supabaseAuth.js");
  showNoUsage(progressBar, label, await noTokenText("Monthly usage: N/A (Not logged in)"));
  updatePlanStatusDisplay(null);
  const planStatusLabel = $("plan-status-label");
  if (planStatusLabel && (await getSession())) planStatusLabel.textContent = "Plan: N/A";
}

// Update quota usage display
export async function updateQuotaDisplay(getBackendUrl) {
  try {
    const progressBar = $("usage-bar");
    const label = $("usage-label");
    const resetLabel = $("usage-reset");

    if (!progressBar || !label) return;

    // Get access token
    const { getAccessToken } = await import("../../agent/modules/supabaseAuth.js");
    const accessToken = await getAccessToken();

    if (!accessToken) {
      await showNotChecked(progressBar, label);
      return;
    }

    // Call /whoami to get quota info
    const whoamiBase = await getBackendUrl("whoami");
    const resp = await ownServerFetch(`${whoamiBase}/whoami?t=${Date.now()}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        Pragma: "no-cache",
      },
    });

    if (!resp.ok) {
      await showNotChecked(progressBar, label);
      return;
    }

    const data = await resp.json();
    if (!data.logged_in) {
      await showNotChecked(progressBar, label);
      return;
    }

    // Update plan status display
    updatePlanStatusDisplay(data);

    if (!data.has_subscription) {
      showNoUsage(progressBar, label, "Monthly usage: N/A (No subscription)");
      return;
    }

    // BYOK / zero-quota: no priority budget → "% of monthly quota" is meaningless
    // (always 0% / Slow) — the quota is zero, not infinite. Show "N/A of monthly
    // quota" instead (parity with iOS). The "byok" debug override forces this so it
    // can be previewed without a real BYOK account.
    const { tabmailBillingBannerDebug } = await browser.storage.local.get({
      tabmailBillingBannerDebug: null,
    });
    const zeroQuota = isZeroQuotaPlan(data) || tabmailBillingBannerDebug === "byok";

    const quotaPercentage = data.quota_percentage ?? null;
    const queueMode = data.queue_mode ?? null;
    const billingPeriodEnd = data.billing_period_end ?? null;

    console.log(
      `[TMDBG Config] Received from whoami - percentage: ${quotaPercentage}, mode: ${queueMode}, billing_period_end: ${billingPeriodEnd}, zeroQuota: ${zeroQuota}`,
    );
    console.log(`[TMDBG Config] whoami plan_tier: ${data.plan_tier ?? "?"}`);

    if (!zeroQuota && quotaPercentage === null) {
      showNoUsage(progressBar, label, "Monthly usage: Loading...");
      return;
    }

    // Update progress bar (hidden when N/A — there's no percentage to show)
    progressBar.style.display = zeroQuota ? "none" : "";
    progressBar.value = quotaPercentage ?? 0;

    // Update label
    if (zeroQuota) {
      // No priority quota → a percentage is meaningless (quota is zero, not ∞).
      label.textContent = "N/A of monthly quota";
      label.style.color = "";
    } else {
      let queueIndicator = "";
      if (queueMode === "fast") {
        queueIndicator = " (Fast queue)";
      } else if (queueMode === "slow") {
        queueIndicator = " (Slow queue)";
      } else if (queueMode === "blocked") {
        queueIndicator = " (Blocked)";
      }

      // IMPORTANT: "Monthly usage" quota is an internal cost cap (max_monthly_cost_cents) determined by the backend.
      // It is NOT the Stripe plan price.
      label.textContent = `${quotaPercentage}% of monthly quota${queueIndicator}`;
    }

    // Update reset/downgrade/cancel label (right side of bar)
    // Priority: cancellation > downgrade > reset date
    const pendingDowngrade = data.pending_downgrade;
    const pendingCancellation = data.pending_cancellation;
    if (resetLabel) {
      if (pendingCancellation && pendingCancellation.cancel_at) {
        // Show cancellation info instead of reset date
        const cancelDate = new Date(pendingCancellation.cancel_at * 1000);
        const year = cancelDate.getFullYear();
        const month = String(cancelDate.getMonth() + 1).padStart(2, "0");
        const day = String(cancelDate.getDate()).padStart(2, "0");
        resetLabel.textContent = `Cancels ${year}/${month}/${day}`;
        resetLabel.style.color = "var(--tag-tm-delete)";
        resetLabel.style.fontWeight = "500";
        console.log(`[TMDBG Config] Showing cancellation info in reset label: ${resetLabel.textContent}`);
      } else if (pendingDowngrade && pendingDowngrade.effective_at) {
        // Show downgrade info instead of reset date
        const downgradeDate = new Date(pendingDowngrade.effective_at * 1000);
        const year = downgradeDate.getFullYear();
        const month = String(downgradeDate.getMonth() + 1).padStart(2, "0");
        const day = String(downgradeDate.getDate()).padStart(2, "0");
        const toPlan = pendingDowngrade.to_plan || "Basic";
        resetLabel.textContent = `Downgrades to ${toPlan} ${year}/${month}/${day}`;
        resetLabel.style.color = "var(--tag-tm-delete)";
        resetLabel.style.fontWeight = "500";
        console.log(`[TMDBG Config] Showing downgrade info in reset label: ${resetLabel.textContent}`);
      } else if (!zeroQuota && billingPeriodEnd) {
        // Show reset date (skipped for zero-quota — there's no quota to reset)
        const resetDate = new Date(billingPeriodEnd * 1000);
        const year = resetDate.getFullYear();
        const month = String(resetDate.getMonth() + 1).padStart(2, "0");
        const day = String(resetDate.getDate()).padStart(2, "0");
        resetLabel.textContent = `Resets ${year}/${month}/${day}`;
        resetLabel.style.color = "";
        resetLabel.style.fontWeight = "";
        console.log(`[TMDBG Config] Reset date: ${resetLabel.textContent}, from timestamp: ${billingPeriodEnd}`);
      } else {
        resetLabel.textContent = "";
        resetLabel.style.color = "";
        resetLabel.style.fontWeight = "";
        console.log(`[TMDBG Config] No billing_period_end available, reset date not shown`);
      }
    }

    // Color warnings based on quota usage (not applicable when N/A)
    if (!zeroQuota) {
      if (quotaPercentage >= 100) {
        label.style.color = "red";
      } else if (quotaPercentage >= 80) {
        label.style.color = "orange";
      } else {
        label.style.color = "";
      }
    }

    console.log(
      `[Config] Quota updated: ${quotaPercentage}% (${queueMode})`,
    );
  } catch (e) {
    console.warn("[TMDBG Config] Failed to update quota display", e);
    await showNotChecked($("usage-bar"), $("usage-label"));
  }
}

