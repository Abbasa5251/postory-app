- When we switch the organization, the brand switcher should also select the relevant brand associated with selected organization. currently brand shows from previously selected organization but the organization changes.

- Audit and fix all Select/dropdown triggers so the selected value renders the item's NAME, not the raw id/slug (Base UI `Select.Value` renders the raw value — see AGENTS.md §3). Approvals filters are already fixed (function-child formatter in `src/components/features/approvals/approvals-filters.tsx`). Remaining call sites to fix the same way: `src/components/features/media/asset-library.tsx` (kind/source/moderation facets), `src/components/auth/organization/invite-member-dialog.tsx` (role select), `src/components/auth/additional-field.tsx`. Ideally make the shared `SelectValue` primitive default to showing the selected item's text so call sites don't each re-solve it.

- I want the owner of the organization to be assigned to each newly created brand by default. 

