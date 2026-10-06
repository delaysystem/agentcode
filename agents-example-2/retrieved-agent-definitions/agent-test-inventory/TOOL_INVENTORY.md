# Agent Tool Inventory

Target alias: `test1empty`
Source: live Salesforce CLI GenAiPlannerBundle files and per-definition Retrieve64 records

Tool names are the action portion of each registered `source`; schemas are the matching Salesforce localAction input/output schemas. Availability below is Retrieve64 registration-time metadata, not runtime execution evidence.

## Coral Cloud Employee Agent (9 tools)

- Channel: `Coral_Cloud_Employee_Agent`
- Retrieve64 definition: `def_f8e691b2f6e49d1d`

1. **QueryRecords** — `EmployeeCopilot__QueryRecords` → `standardInvocableAction://queryRecords`; inputs: query, customizationInstructions; registration metadata unavailable (404).
2. **Issue_Resort_Credit** — `tubot__Issue_Resort_Credit` → `flow://tubot__Issue_Resort_Credit`; inputs: amount, contactid; registered action metadata available (200).
3. **Get_Customer_From_Email_or_Membership_Number** — `tubot__Get_Customer_From_Email_or_Membership_Number` → `flow://tubot__Get_Customer_From_Email_or_Membership_Number`; inputs: customerEmail, customerMembershipNumber; registered action metadata available (200).
4. **SummarizeRecord** — `EmployeeCopilot__SummarizeRecord` → `standardInvocableAction://getRecordSummarizationPrompt`; inputs: recordId; registration metadata unavailable (404).
5. **Check_Weather** — `tubot__Check_Weather` → `apex://tubot__CheckWeather`; inputs: dateToCheck; registered action metadata available (200).
6. **Issue_Bulk_Resort_Credits** — `tubot__Issue_Bulk_Resort_Credits` → `flow://tubot__Issue_Bulk_Resort_Credits`; inputs: amount, contactRecords; registered action metadata available (200).
7. **GetRecordDetails** — `EmployeeCopilot__GetRecordDetails` → `standardInvocableAction://getDataForGrounding`; inputs: recordId; registration metadata unavailable (404).
8. **Generate_Personalized_Schedule_EA** — `tubot__Generate_Personalized_Schedule_EA` → `generatePromptResponse://tubot__Generate_Personalized_Schedule`; inputs: Input:contactId, outputLanguage; registered action metadata available (200).
9. **AnswerQuestionsWithKnowledge** — `EmployeeCopilot__AnswerQuestionsWithKnowledge` → `standardInvocableAction://streamKnowledgeSearch`; inputs: inspect JSON schema; registration metadata unavailable (404).

## DATA360TEST (21 tools)

- Channel: `DATA360TEST_v1`
- Retrieve64 definition: `def_8768e45187c89965`

1. **GetSegMemberAbsentFilters** — `DataCloudAgent__GetSegMemberAbsentFilters` → `standardInvocableAction://getSegMemberAbsentFilters`; inputs: profileIdentifier, profileKqId, segmentIdentifier; registration metadata unavailable (400).
2. **FetchSegmentsSchedule** — `DataCloudAgent__FetchSegmentsSchedule` → `standardInvocableAction://fetchSegmentsSchedule`; inputs: segmentIdentifier; registration metadata unavailable (400).
3. **GetSegmentByNameOrId** — `D360MarketingAgent__GetSegmentByNameOrId` → `standardInvocableAction://getSegmentByNameOrId`; inputs: segmentNameOrId; registration metadata unavailable (400).
4. **GetSegmentCount** — `D360MarketingAgent__GetSegmentCount` → `standardInvocableAction://getSegmentCount`; inputs: dslJson, includeBreakdown, includePreview; registration metadata unavailable (400).
5. **CreateSegment** — `D360MarketingAgent__CreateSegment` → `standardInvocableAction://createSegment`; inputs: name, description, segmentType, dslJson; registration metadata unavailable (400).
6. **CheckSegMemberPresence** — `DataCloudAgent__CheckSegMemberPresence` → `standardInvocableAction://cdpValidateSegmentMember`; inputs: profileInfoJsonList, segmentIdentifier, useCurrentDefinition; registration metadata unavailable (400).
7. **segmentObservabilityMetrics** — `DataCloudAgent__segmentObservabilityMetrics` → `standardInvocableAction://cdpSegmentObservabilityMetrics`; inputs: segmentIdentifier; registration metadata unavailable (400).
8. **GetSegmentBillingEstimate** — `DataCloudAgent__GetSegmentBillingEstimate` → `standardInvocableAction://getSegmentBillingEstimate`; inputs: segmentIdentifier; registration metadata unavailable (400).
9. **PublishSegment** — `D360MarketingAgent__PublishSegment` → `standardInvocableAction://publishSegment`; inputs: segmentId, publishType; registration metadata unavailable (400).
10. **ExtractConditions** — `D360MarketingAgent__ExtractConditions` → `standardInvocableAction://extractConditions`; inputs: userUtterance, userSelection, previousResponseId, priorConditionsJson, priorCandidatesJson, rewrittenUtterance; registration metadata unavailable (400).
11. **GenerateSegmentDsl** — `D360MarketingAgent__GenerateSegmentDsl` → `standardInvocableAction://generateSegmentDsl`; inputs: userUtterance, conditionMappingsJson, pathMappingsJson, logicalShapeJson, segmentOnEntity, dataspace, previousResponseId, selectedCisJson, nestedSegmentsJson; registration metadata unavailable (400).
12. **CreateOrUpdateSegment** — `D360MarketingAgent__CreateOrUpdateSegment` → `standardInvocableAction://createOrUpdateSegment`; inputs: includeFilters, excludeFilters, segmentOnEntity, dataspace, segmentId, displayName, description, criteriaMode, publishSchedule; registration metadata unavailable (400).
13. **SearchAlmAttributes** — `D360MarketingAgent__SearchAlmAttributes` → `standardInvocableAction://searchAlmAttributes`; inputs: utterance, startEntity, dataspace, maxDepth, isMixedCardinality, selectedDmosJson, selectedCisJson, userSelection, priorResultJson; registration metadata unavailable (400).
14. **ResolvePaths** — `D360MarketingAgent__ResolvePaths` → `standardInvocableAction://resolvePaths`; inputs: userUtterance, conditionMappingsJson, segmentOnEntity, dataspace, userSelection, previousResponseId; registration metadata unavailable (400).
15. **MapConditions** — `D360MarketingAgent__MapConditions` → `standardInvocableAction://mapConditions`; inputs: userUtterance, conditionsJson, segmentOnEntity, dataspace, relevantAttributesJson, selectedCisJson, selectedSegmentsJson; registration metadata unavailable (400).
16. **ResolveValues** — `D360MarketingAgent__ResolveValues` → `standardInvocableAction://resolveValues`; inputs: userUtterance, conditionMappingsJson, segmentOnEntity, dataspace, userSelection, priorMappingsJson, selectedCisJson; registration metadata unavailable (400).
17. **MergeSegmentCriteria** — `D360MarketingAgent__MergeSegmentCriteria` → `standardInvocableAction://mergeSegmentCriteria`; inputs: segmentId, newFilters, newExcludeFilters, canvasCriteriaJson, userUtterance, mode, currentCriteria, currentExcludeCriteria, segmentOnEntity, dataspace; registration metadata unavailable (400).
18. **SelectMappingDmos** — `D360MarketingAgent__SelectMappingDmos` → `standardInvocableAction://selectMappingDmos`; inputs: utterance, startEntity, dataspace, maxDepth, isMixedCardinality, conditionsJson, publishType; registration metadata unavailable (400).
19. **SelectSegmentOnEntity** — `D360MarketingAgent__SelectSegmentOnEntity` → `standardInvocableAction://selectSegmentOnEntity`; inputs: userUtterance, dataspace, providedEntity, userSelection, previousResponseId; registration metadata unavailable (400).
20. **CdpSegmentOverlapAction** — `DataCloudAgent__CdpSegmentOverlapAction` → `standardInvocableAction://cdpSegmentOverlapAction`; inputs: segmentIdentifiers; registration metadata unavailable (400).
21. **CdpCreateOverlapSegment** — `DataCloudAgent__CdpCreateOverlapSegment` → `standardInvocableAction://cdpCreateOverlapSegment`; inputs: segmentIdentifiers; registration metadata unavailable (400).

## CoolAgent (17 tools)

- Channel: `CoolAgent_v1`
- Retrieve64 definition: `def_5466832541c652d4`

1. **SendEmailVerificationCode** — `SvcCopilotTmpl__SendEmailVerificationCode` → `flow://SvcCopilotTmpl__SendVerificationCode`; inputs: customerToVerify; registration metadata unavailable (400).
2. **VerifyCustomer** — `SvcCopilotTmpl__VerifyCustomer` → `flow://SvcCopilotTmpl__VerifyCode`; inputs: authenticationKey, customerCode, customerId, customerType; registration metadata unavailable (400).
3. **AnswerQuestionsWithKnowledge** — `EmployeeCopilot__AnswerQuestionsWithKnowledge` → `standardInvocableAction://streamKnowledgeSearch`; inputs: query, citationsUrl, ragFeatureConfigId, citationsEnabled; registration metadata unavailable (400).
4. **IdentifyCustomerByEmail** — `SvcCopilotTmpl__IdentifyCustomerByEmail` → `flow://SvcCopilotTmpl__IdentifyCustomer`; inputs: emailAddress; registration metadata unavailable (400).
5. **FinalizeReservation** — `SvcCopilotTmpl__FinalizeReservation` → `flow://SvcCopilotTmpl__FinalizeReservation`; inputs: contactRecord, dateTime; registration metadata unavailable (400).
6. **GetReservationTimeSlots** — `SvcCopilotTmpl__GetReservationTimeSlots` → `flow://SvcCopilotTmpl__GetAvailableTimeSlots`; inputs: date; registration metadata unavailable (400).
7. **CancelOrder** — `SvcCopilotTmpl__CancelOrder` → `flow://SvcCopilotTmpl__CancelOrder`; inputs: orderNumber; registration metadata unavailable (400).
8. **GetOrderByOrderNumber** — `SvcCopilotTmpl__GetOrderByOrderNumber` → `flow://SvcCopilotTmpl__GetOrderByOrderNumber`; inputs: contactRecord, orderNumber; registration metadata unavailable (400).
9. **GetOrdersByContact** — `SvcCopilotTmpl__GetOrdersByContact` → `flow://SvcCopilotTmpl__GetOrdersByContact`; inputs: contactRecord; registration metadata unavailable (400).
10. **GetDeliveryTimeSlots** — `SvcCopilotTmpl__GetDeliveryTimeSlots` → `flow://SvcCopilotTmpl__GetDeliveryTimeSlots`; inputs: date; registration metadata unavailable (400).
11. **FinalizeNewDeliveryTime** — `SvcCopilotTmpl__FinalizeNewDeliveryTime` → `flow://SvcCopilotTmpl__FinalizeDeliveryTime`; inputs: contactRecord, dateTime; registration metadata unavailable (400).
12. **UpdateVerifiedContact** — `SvcCopilotTmpl__UpdateVerifiedContact` → `flow://SvcCopilotTmpl__UpdateVrfyCtct`; inputs: verifiedContactID, newCity, newEmailAddress, newPhoneNumber, newPostalCode, newState, newStreetAddress; registration metadata unavailable (400).
13. **ResetSecurePassword** — `SvcCopilotTmpl__ResetSecurePassword` → `flow://SvcCopilotTmpl__ResetScrPassword`; inputs: verifiedContactID; registration metadata unavailable (400).
14. **GetCasesForVerifiedContact** — `SvcCopilotTmpl__GetCasesForVerifiedContact` → `flow://SvcCopilotTmpl__GetCasesVrfyCtct`; inputs: verifiedContactID; registration metadata unavailable (400).
15. **GetCaseByVerifiedCaseNumber** — `SvcCopilotTmpl__GetCaseByVerifiedCaseNumber` → `flow://SvcCopilotTmpl__GetCaseByVrfyCaseNbr`; inputs: verifiedContactID, caseNumber; registration metadata unavailable (400).
16. **AddCaseComment** — `SvcCopilotTmpl__AddCaseComment` → `flow://SvcCopilotTmpl__AddCaseComment`; inputs: caseRecord, caseComment; registration metadata unavailable (400).
17. **CreateCaseEnhancedData** — `SvcCopilotTmpl__CreateCaseEnhancedData` → `flow://SvcCopilotTmpl__CreateCaseEnhancedData`; inputs: verifiedCustomerID, messagingSessionID, caseSubject, caseDescription; registration metadata unavailable (400).

## Notes

- Retrieve64 endpoints are opaque tool identifiers and are included only in the JSON file.
- The JSON contains Salesforce tool schemas and registration diagnostics; it excludes Retrieve64 stored credentials, Salesforce access tokens, and channel secrets.
- Registration metadata is not proof of invocation. Runtime calls must be made through the gateway conversation webhook and checked in Retrieve64.
