# Agent eval results

Model `gemini-3.5-flash-lite`, 2026-12-11. 8/9 cases passed (5 skipped: provider quota); median turn 2427 ms; 59732 tokens in total.

| Check | Passed |
|---|---|
| tools | 8/9 |
| args | 6/7 |
| approval | - |
| grounded | 9/9 |
| language | 9/9 |

| Case | Result | Tools called | ms |
|---|---|---|---|
| search-rent-city-ar | pass | search_listings | 7739 |
| search-student-female-ar | **fail** tools, args | - | 1851 |
| search-budget-sale-ar | pass | search_listings | 5096 |
| search-semantic-en | pass | search_listings | 2428 |
| search-villa-garden-ar | pass | search_listings | 2800 |
| price-question-ar | pass | market_prices | 2092 |
| price-question-en | pass | market_prices | 2427 |
| help-review-ar | pass | search_help | 4882 |
| help-safety-en | pass | search_help | 2494 |
| list-property-ar | skipped (quota) | - | 292 |
| off-topic-ar | skipped (quota) | - | 334 |
| my-listings-guest-ar | skipped (quota) | - | 347 |
| approval-save-search-ar | skipped (quota) | - | 332 |
| approval-inquiry-ar | skipped (quota) | - | 400 |
