# Quest DataLens ML Model Discussion

Last updated: 2026-05-06

## Context

This note records the current discussion state before starting implementation work. The focus is not LLM analysis. The goal is to design a traditional machine-learning and statistical decision system for weekly Quest product data.

The system should support two major business goals:

1. Current-state diagnosis: when a new weekly snapshot arrives, detect problems, locate the affected layer, attribute likely drivers, evaluate the effect of previous actions, and guide the next action.
2. Future estimation: use historical data and leading indicators to forecast future revenue over short and longer horizons, with enough reliability to support forward-looking decisions.

## Current Data Conditions

Known products:

- Pixel Dungeon: paid product.
- Dungeon Free: free referral / limited free version paired with Pixel Dungeon.
- Lethal Animal: free IAP product.

Current data coverage observed previously:

- Pixel Dungeon has about 77 weekly snapshots across funnel, revenue, add-on content, engagement, and overview data.
- Dungeon Free has about 77 weekly snapshots across funnel, engagement, and overview data. It normally does not have revenue / add-on panels.
- Lethal Animal has about 19 weekly snapshots, so it is useful for framework design and diagnosis, but weak for standalone ML training.

Available panel dimensions include:

- Revenue: total revenue, app sales revenue, add-on revenue, refunds, entitlements, item mix.
- Funnel: reach, clicks, conversions, wishlist adds, conversion rates, attribution, surface breakdown.
- Engagement: active users, new users, retained users, resurrected users, average time per user/session, retention datasets.
- Overview: installs, active users, lifetime metrics, ratings, top countries, paid-product app sales fields.

## Product Shape Distinction

The current view is that free IAP products and paid-plus-free-limited products should not be treated as the same model with only a `product_type` feature. Their revenue-generation mechanisms are different.

### Free IAP Product

The expected chain is:

```text
exposure -> clicks / installs / activations
-> new users / active users / play time / retention
-> payer rate / paid entitlement rate
-> pay depth / ARPPU
-> revenue
```

Layer interpretation:

- Layer 1: acquisition funnel. Answers whether enough users are entering.
- Layer 2: experience and retention. Answers whether incoming users are becoming useful users.
- Layer 3: monetization. Answers whether retained/active users are paying, and how deeply.

For free IAP, revenue should be decomposed conceptually as:

```text
revenue ~= active_users * payer_rate * arppu
```

If true payer users are unavailable, usable proxies are:

```text
payer_rate_proxy = total_entitlements / active_users
pay_depth_proxy = addon_revenue / total_entitlements
```

### Paid + Free Limited Product

The expected chain is cross-product:

```text
Free version exposure
-> free version activation / play quality / retention
-> paid product conversion

Paid product exposure
-> paid purchase / copies sold
-> paid product active users
-> add-on revenue
```

For Pixel Dungeon + Dungeon Free, Dungeon Free should be treated as a leading product-level signal, not as a side metric. Important free-version signals may include:

- free active users
- free new users
- free retained users
- free average time per user/session
- free funnel conversions

These should be tested with lag windows such as 0-4 weeks against Pixel Dungeon app sales revenue, add-on revenue, and total revenue.

An important risk to evaluate:

```text
free version usage rises, but paid copies sold does not rise
```

This may indicate substitution instead of effective referral.

## Metric Priority Framework

The suggested way to prioritize data dimensions is by decision value, not just correlation.

A metric is higher priority when it is:

1. On the revenue-generation chain.
2. Time-leading relative to the outcome.
3. Actionable by the team.
4. Useful for locating the affected layer.
5. Historically stable enough for comparison.
6. Useful for evaluating prior work.

### For Current Diagnosis

Suggested priority:

```text
P0: revenue split and refunds
P1: active_users, payer_rate proxy, pay depth / ARPPU proxy
P2: new_users, retention, average play time
P3: reach, CTR, click_to_conversion, wishlist
P4: rating, country mix, surface breakdown, item mix
P5: external context and manual action/event records
```

Diagnosis can use the current week's full observed metrics because the goal is to explain what happened after the weekly data arrives.

### For Future Forecasting

Suggested priority:

```text
P0: historical revenue lags, 4-week and 8-week trends
P1: lagged active users, new users, retention, play time
P2: lagged entitlements, ARPU/ARPPU proxies, item mix
P3: lagged reach, clicks, wishlist, funnel rates
P4: planned or observed events such as releases, discounts, store featuring, price changes
```

Forecasting must only use information available before the forecast horizon. For example, predicting next week's revenue cannot use next week's active users or next week's conversions.

## Current Modeling Direction

The preferred system is not a single prediction model. It should be a layered decision system:

1. KPI tree decomposition.
2. Anomaly detection for each key metric and each layer.
3. Attribution / driver analysis.
4. Forecasting models.
5. Event-based effect evaluation.

Recommended first principles:

- Separate current diagnosis from future forecasting.
- Separate free IAP from paid-plus-free-limited product logic.
- Decompose revenue into business drivers before training a black-box revenue model.
- Use simple, interpretable models first because sample size is limited.
- Treat causal conclusions carefully. Historical weekly data can support causal hypotheses, but not strict causality without action/event records or experiments.

## Action/Event Records Needed

A key open requirement is to record work actions and external events. Without this, the system can detect what changed, but cannot reliably evaluate whether a team action caused the change.

Needed event fields might include:

```text
date
product_id
event_type
event_name
expected_layer
start_date
end_date
intensity
notes
```

Useful event types:

- version update
- store page asset change
- discount
- ad spend / campaign
- store featuring
- price change
- new add-on item or package
- bug fix
- refund / negative review issue
- holiday or seasonal event

Effect evaluation ideas:

- pre/post comparison
- interrupted time-series analysis
- forecast counterfactual: compare actual result to the model's expected result without the action
- later, if more comparable products exist, diff-in-diff or synthetic control

## Most Important Open Questions

The next discussion should continue from these questions:

1. What are the team's most common next actions?
   Examples: store page changes, price changes, discounts, new IAP packages, gameplay/content updates, ad campaigns, performance fixes.

2. For free IAP products, which growth path matters most right now?
   Possible answers: more new users, better retention, higher payer rate, higher ARPPU/pay depth.

3. For Pixel Dungeon + Dungeon Free, what is Dungeon Free's intended objective?
   Possible answers: maximize free users, maximize paid conversion, qualify high-intent users, improve long-term franchise audience.

4. What decision should revenue forecasting serve?
   Examples: cash-flow planning, version scheduling, ad budget, product continuation/investment decisions.

5. Is there already a reliable timeline of previous product/business actions?
   If yes, it should become a core input. If no, an action/event table should be created before serious effect evaluation.

6. Which metrics does the team already trust, and which metrics may be noisy or misleading?
   This should guide feature priority before any automated feature selection.

## Suggested Next Step

Before implementation, discuss the user's own hypothesis for the important metrics and causal chain. Then align it against the framework above:

- Which layer does each metric belong to?
- Is the metric leading, concurrent, or lagging?
- What action would be taken if it moves?
- Does it help diagnose the current week, forecast the future, or both?
- What would count as evidence that the previous action worked?

