# Salesforce agent live test report

Date: 2026-09-28  
Target CLI alias: `test1empty`  
Method: conversations sent to `tubot-new-gateway`; tool requests observed in a sanitized live `retrieve64` tail; state changes checked independently with Salesforce CLI. No direct POSTs were made to Retrieve64 tool endpoints.

The SF CLI retrieval contains 178 metadata files, including all three bot definitions, planner bundles and decoded Agent Script files, local action schemas, Coral Flow/Apex/prompt-template/object metadata, and the Retrieve64 inventory. The inventory covers 47 tools: Coral Cloud Employee Agent (9), DATA360TEST (21), and CoolAgent (17). The executed conversation summaries are in `conversation-results.jsonl`; test Contacts are in `test-fixtures.json`.

## Verified live results

- Coral `GetRecordDetails` and `SummarizeRecord` executed against a real test Contact. The details action returned the Contact's stored first and last name; the summary included the stored last name. Salesforce CLI independently confirmed those fields. Neither action used its local hardcoded fallback.
- Coral `QueryRecords` returned HTTP 200 and `totalSize: 0`, while Salesforce CLI found one Contact matching the exact test last name. The tool returned an incorrect result.
- Coral `Get_Customer_From_Email_or_Membership_Number` reached Retrieve64 and returned 400. Its Flow query references `Contact.Membership_Number__c`, which Salesforce CLI reports as `INVALID_FIELD`.
- Coral `Issue_Resort_Credit` reached Retrieve64 and returned 400. `Issue_Bulk_Resort_Credits` reported tool success/HTTP 200, but a subsequent Salesforce CLI query of the namespaced target object `tubot__Credit__c` found zero records. Treat the bulk response as a false success; neither action produced a verifiable credit.
- Coral `Generate_Personalized_Schedule_EA` reached Retrieve64 and returned 400. Salesforce CLI confirms `Contact.Interest1__c`, `Interest2__c`, and `Interest3__c` do not exist in this org.
- DATA360TEST `GetSegmentByNameOrId` by Salesforce ID succeeded and matched CLI data. Its name-based lookup returned 400. `GetSegmentBillingEstimate` by Salesforce ID succeeded and used the CLI-confirmed member count of 0; the name-based lookup returned 400.
- DATA360TEST `FetchSegmentsSchedule` returned 400 because its SOQL selects missing `MarketSegment.PublishScheduleHour`. `segmentObservabilityMetrics` returned 400 because it selects missing `MarketSegment.LastPublishedStatus`; CLI reproduced the field error.
- DATA360TEST `CreateSegment` created one real MarketSegment. The conversation requested type UI, but Salesforce CLI shows the stored type is DBT. The saved record's member count is 0.
- DATA360TEST `PublishSegment` was selected through conversation and reached Retrieve64. Salesforce CLI later observed `PublishStatus=SUCCESS`, `SegmentStatus=ACTIVE`, and member count 0 for the test segment. This is an independently verified successful mutation.
- `CreateOrUpdateSegment` was attempted through conversation but the gateway returned HTTP 500 without selecting or invoking the tool.
- CoolAgent conversations for contact lookup and an unverified order request selected the internal `go_to_GeneralFAQ` transition; Retrieve64 then returned 404 for that transition path. No CoolAgent action ran, and this does not establish that the identity gate works.

## Tool-by-tool disposition

`Executed` means the action was selected by conversation and reached its Retrieve64 endpoint. `Skipped` means the local implementation is fixed/mock data, depends on unavailable target metadata, requires a verified customer, or would perform an unsafe test mutation without a test fixture.

### Coral Cloud Employee Agent

| Tool | Result |
| --- | --- |
| `QueryRecords` | Executed; returned 0, while CLI found 1 exact match. Fail. |
| `Issue_Resort_Credit` | Executed; 400. CLI later found no credit record. |
| `Get_Customer_From_Email_or_Membership_Number` | Executed; 400 due missing `Membership_Number__c`. |
| `SummarizeRecord` | Executed; summary included the saved test last name; CLI confirmed it. Pass. |
| `Check_Weather` | Skipped: retrieved Apex `WeatherService` returns hardcoded demo weather; no real weather API is wired. |
| `Issue_Bulk_Resort_Credits` | Executed; reported 200 success, but CLI found zero `tubot__Credit__c` records. Fail. |
| `GetRecordDetails` | Executed; returned saved Contact fields matching CLI; no fallback status text. Pass. |
| `Generate_Personalized_Schedule_EA` | Executed; 400 due missing Contact interest fields. |
| `AnswerQuestionsWithKnowledge` | Skipped: `Knowledge__kav` is unsupported in this org and the handler returns a fabricated fallback answer on query failure. |

### DATA360TEST

| Tool | Result |
| --- | --- |
| `GetSegMemberAbsentFilters` | Skipped: handler returns fixed empty filters and a canned explanation. |
| `FetchSegmentsSchedule` | Executed; 400 because `PublishScheduleHour` is absent. |
| `GetSegmentByNameOrId` | Executed by ID: pass against CLI. Name lookup: 400 from malformed ID/name filter. |
| `GetSegmentCount` | Skipped: handler returns a constant count of 1. |
| `CreateSegment` | Executed; record created, but requested UI type was saved as DBT. Fail on requested shape. |
| `CheckSegMemberPresence` | Skipped: handler always returns `isPresent: true`. |
| `segmentObservabilityMetrics` | Executed; 400 because `LastPublishedStatus` is absent. |
| `GetSegmentBillingEstimate` | Executed by ID: estimate used CLI-confirmed count 0. Name lookup: 400 from malformed filter. |
| `PublishSegment` | Executed; CLI confirmed publish completed successfully on the test segment. |
| `ExtractConditions` | Skipped: handler returns a canned `Status = VIP` condition. |
| `GenerateSegmentDsl` | Skipped: handler returns a fixed DSL condition. |
| `CreateOrUpdateSegment` | Conversation returned 500 before selecting/invoking the action. |
| `SearchAlmAttributes` | Skipped: handler returns hardcoded attributes. |
| `ResolvePaths` | Skipped: handler returns a fixed direct path. |
| `MapConditions` | Skipped: handler returns a fixed `ssot__Id__c = VIP` mapping. |
| `ResolveValues` | Skipped: handler only passes through supplied mappings. |
| `MergeSegmentCriteria` | Skipped: handler passes through the supplied filters. |
| `SelectMappingDmos` | Skipped: handler echoes a fixed/default entity. |
| `SelectSegmentOnEntity` | Skipped: handler echoes a fixed/default entity and dataspace. |
| `CdpSegmentOverlapAction` | Skipped: handler reports a hardcoded 42.5% overlap. |
| `CdpCreateOverlapSegment` | Skipped: its implementation creates a broad all-Individual segment and reports a fabricated overlap percentage. |

### CoolAgent

| Tool | Result |
| --- | --- |
| `SendEmailVerificationCode` | Not invoked: no controlled inbox was provided; the required verification Flow is absent. |
| `VerifyCustomer` | Not invoked: no real one-time code or deployed verification Flow. |
| `AnswerQuestionsWithKnowledge` | Not invoked: Knowledge is unsupported and the handler has a fabricated fallback. |
| `IdentifyCustomerByEmail` | Conversation did not select it; the router selected an internal transition that Retrieve64 returned 404 for. Its target Flow is absent. |
| `FinalizeReservation` | Not invoked: requires verified identity and a real reservation test fixture; target Flow absent. |
| `GetReservationTimeSlots` | Not invoked: the unverified router did not reach the reservation topic; target Flow absent. |
| `CancelOrder` | Not invoked: destructive and requires verified identity; target Flow absent. |
| `GetOrderByOrderNumber` | Not invoked: protected order data; target Flow absent. |
| `GetOrdersByContact` | Not invoked: protected customer data; target Flow absent. |
| `GetDeliveryTimeSlots` | Not invoked: the unverified router did not reach the delivery topic; target Flow absent. |
| `FinalizeNewDeliveryTime` | Not invoked: mutates a delivery reservation; target Flow absent. |
| `UpdateVerifiedContact` | Not invoked: changes customer PII; target Flow absent. |
| `ResetSecurePassword` | Not invoked: credential action requires verified identity; target Flow absent. |
| `GetCasesForVerifiedContact` | Not invoked: protected case data; target Flow absent. |
| `GetCaseByVerifiedCaseNumber` | Not invoked: protected case data; target Flow absent. |
| `AddCaseComment` | Not invoked: mutates a case; target Flow absent. |
| `CreateCaseEnhancedData` | Not invoked: creates a case and requires verified identity; target Flow absent. |

Salesforce CLI listed 12 Flow definitions in the org and none of the CoolAgent `SvcCopilotTmpl__*` flows, including its send-code and verify-code flows.

## Safety and limitations

- No verification flag, database state, or Salesforce record was edited to impersonate verification. `verify-coolagent-contact.ts` uses a real one-time code entered privately in a TTY and fails closed unless a controlled mailbox, deployed verification flows, and confirmed safe deployed-gateway logging are available.
- The target org has no test mailbox. The verification helper was not used to send an email.
- The public Retrieve64 `GET /definitions` response includes stored credential material. This was not printed or queried again; per-definition records were used for the inventory. The endpoint needs access control and response redaction.
- Retrieve64 was monitored live with a sanitizer; logs showed tool paths and HTTP statuses without logging tool arguments.
- Salesforce fixture Contacts and the test MarketSegment remain in the target org for review. The segment was published and finished with zero members.
- This workspace has no `.git` repository, so the required commit could not be created. No worker source was changed and no deployment was run.
