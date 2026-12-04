import { fileURLToPath } from "node:url";
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import { type CfnStage, HttpApi, HttpMethod } from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import { AttributeType, BillingMode, ProjectionType, Table, TableEncryption } from "aws-cdk-lib/aws-dynamodb";
import { Effect, PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { Architecture, Runtime } from "aws-cdk-lib/aws-lambda";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { type ICommandHooks, NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { CfnSchedule } from "aws-cdk-lib/aws-scheduler";
import { Queue, QueueEncryption } from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";
import {
  ACCOUNT,
  ADMIN_FUNCTION_NAME,
  APP_SCHEDULES_FUNCTION_NAME,
  APP_SCHEDULES_QUEUE_NAME,
  APP_SCHEDULES_READ_ATTRIBUTES,
  APP_SCHEDULES_SCHEDULE_NAME,
  APP_SCHEDULES_SCHEDULER_ROLE_NAME,
  APP_SCHEDULES_UPDATE_ATTRIBUTES,
  APP_SERVER_ROLE_PREFIX,
  APP_SERVERS_ROUTER_FUNCTION_NAME,
  AI_DLQ_NAME,
  AI_QUEUE_NAME,
  AI_WORKER_FUNCTION_NAME,
  AI_WORKER_BUILD_CHECK_ATTRIBUTES,
  AI_WORKER_BUILD_UPDATE_ATTRIBUTES,
  AI_WORKER_UPDATE_ATTRIBUTES,
  API_NAME,
  APP_AI_FOUNDATION_MODEL_ID,
  APP_AI_FUNCTION_NAME,
  APP_AI_LEADING_KEYS,
  APP_COST_LEADING_KEYS,
  APP_COST_READ_ATTRIBUTES,
  APP_COST_WRITE_ATTRIBUTES,
  APP_AI_MODEL_ID,
  APP_AI_READ_ATTRIBUTES,
  APP_AI_TRANSCRIPTION_JOB_PREFIX,
  APP_AI_TRANSCRIPTS_PREFIX,
  APP_AI_WRITE_ATTRIBUTES,
  APP_DATA_FUNCTION_NAME,
  APP_EMAIL_ALLOW_READ_ATTRIBUTES,
  APP_EMAIL_EVENT_UPDATE_ATTRIBUTES,
  APP_EMAIL_EVENTS_FUNCTION_NAME,
  APP_EMAIL_EVENTS_RULE_ARN,
  APP_EMAIL_FUNCTION_NAME,
  APP_EMAIL_LEADING_KEYS,
  APP_EMAIL_ROUTE_READ_ATTRIBUTES,
  APP_EMAIL_ROUTE_UPDATE_ATTRIBUTES,
  APP_EMAIL_SETTINGS_READ_ATTRIBUTES,
  APP_EMAIL_STOP_PUT_ATTRIBUTES,
  APP_DATA_WRITE_ATTRIBUTES,
  APP_LIVE_READ_ATTRIBUTES,
  APP_MEDIA_BUCKET_NAME,
  APP_MEDIA_FUNCTION_NAME,
  APP_MEDIA_KEY_PREFIX,
  APP_MEDIA_READ_ATTRIBUTES,
  APP_MEDIA_WRITE_ATTRIBUTES,
  APP_EDIT_PROFILE_CHECK_ATTRIBUTES,
  APP_EDIT_PUT_ATTRIBUTES,
  APP_EDIT_READ_ATTRIBUTES,
  APP_EDIT_TOKEN_PUT_ATTRIBUTES,
  APP_EDIT_UPDATE_ATTRIBUTES,
  APP_TOKEN_READ_ATTRIBUTES,
  APP_SERVER_KEY_READ_ATTRIBUTES,
  APP_SECRET_DATE_ATTRIBUTES,
  APP_SECRETS_PARAMETER_PATH,
  ATTRIBUTE_LIMITED_RETURN_VALUES,
  BUILD_QUEUE_NAME,
  BUILD_QUEUE_PARTITION,
  BUILD_RETRIES_PARTITION,
  BUILD_SLOTS_PARTITION,
  BY_TYPE_INDEX_ATTRIBUTES,
  BY_TYPE_INDEX_KEY,
  BY_TYPE_INDEX_NAME,
  FACILITATOR_BUILD_READ_ATTRIBUTES,
  FACILITATOR_FUNCTION_NAME,
  FACILITATOR_INDEX_READ_ATTRIBUTES,
  FACILITATOR_INDEX_TYPES,
  FACILITATOR_NICK_READ_ATTRIBUTES,
  FACILITATOR_PARTICIPANT_UPDATE_ATTRIBUTES,
  RETRY_REQUEST_ATTRIBUTES,
  CONVERSATION_FUNCTION_NAME,
  CONVERSATION_UPDATE_ATTRIBUTES,
  FOUNDATION_MODEL_ID,
  MODEL_ID,
  REGION,
  HEALTH_FUNCTION_NAME,
  PARTICIPANT_FUNCTION_NAME,
  PARTICIPANT_NICK_PUT_ATTRIBUTES,
  PARTICIPANT_PROFILE_UPDATE_ATTRIBUTES,
  QUEUE_COUNT_ATTRIBUTES,
  SENDER_ADDRESS,
  SESSION_ALLOW_READ_ATTRIBUTES,
  SES_SEND_RESOURCES,
  SETTINGS_PARTITION,
  SETTINGS_READ_ATTRIBUTES,
  SETTINGS_UPDATE_ATTRIBUTES,
  SECRETS_FUNCTION_NAME,
  SIGN_IN_CODE_PUT_ATTRIBUTES,
  SIGN_IN_CODE_FUNCTION_NAME,
  SIGN_IN_VERIFY_EMAIL_UPDATE_ATTRIBUTES,
  SIGN_IN_VERIFY_FUNCTION_NAME,
  SIGN_IN_VERIFY_PROFILE_UPDATE_ATTRIBUTES,
  SIGN_IN_VERIFY_SESSION_PUT_ATTRIBUTES,
  SLOT_RELEASE_ATTRIBUTES,
  SLOT_RELEASE_CHECK_ATTRIBUTES,
  TABLE_NAME,
} from "./config.js";

/** Lambda handlers live with the rest of the API code. */
export const API_HANDLERS_DIR = fileURLToPath(new URL("../../platform/api/handlers", import.meta.url));

/** Default-stage throttle: a cheap guard against runaway clients (the workshop needs ~15 requests/s). */
export const API_THROTTLE = { rateLimit: 50, burstLimit: 100 } as const;

/**
 * Route throttle for `POST /api/sign-in/code` (ticket 1.4): reachable without sign-in and every
 * well-formed request holds a Lambda for 3 s, so a flood at the stage limit would keep ~150
 * executions busy in an account whose Lambda concurrency is shared. ~15 people need far less.
 */
export const SIGN_IN_CODE_ROUTE_KEY = "POST /api/sign-in/code";
export const SIGN_IN_CODE_THROTTLE = { rateLimit: 5, burstLimit: 10 } as const;

/**
 * Route throttle for `POST /api/sign-in/verify` (ticket 1.5): like the code route, reachable
 * without sign-in and every well-formed request holds a Lambda for 3 s. Guessing is already
 * capped by the 5 wrong tries per address.
 */
export const SIGN_IN_VERIFY_ROUTE_KEY = "POST /api/sign-in/verify";
export const SIGN_IN_VERIFY_THROTTLE = { rateLimit: 5, burstLimit: 10 } as const;

/**
 * Route throttles for the data API (ticket 2.4), for all apps together: reachable by anyone with an
 * app's address. Each app's daily write budget caps what writes cost; the throttles cap the requests
 * (and their reads of the small totals item). PUT and DELETE get 30 requests/s (burst 60), enough for a
 * workshop room pressing shared counters (a throttled request answers 429), GET 20/s (burst 40).
 * OPTIONS 20/s (burst 40) too: every preflight invokes the function.
 */
export const APP_DATA_WRITE_THROTTLE = { rateLimit: 30, burstLimit: 60 } as const;
export const APP_DATA_READ_THROTTLE = { rateLimit: 20, burstLimit: 40 } as const;
/** The data API's CORS preflight: browsers keep its answer 600 s, so few are sent; each still invokes the function. */
export const APP_DATA_PREFLIGHT_THROTTLE = { rateLimit: 20, burstLimit: 40 } as const;

/**
 * Route throttles for the media API (ticket 3.18), for all apps together. An upload carries up to 4 MB, so PUT gets
 * 2 requests/s (burst 10; try 2, cost accepted by Franck 2026-11-26): a room of 45 taking a photo each at once passes
 * in ~20 s (3.19 retries a 429), and it bounds what anonymous junk can cost (each request is billed by API Gateway in
 * 512 KB units, and invokes the function unless WAF's media-auth rule stopped it). DELETE 10/s (burst 20); the preflight
 * as for the data API.
 */
export const APP_MEDIA_UPLOAD_THROTTLE = { rateLimit: 2, burstLimit: 10 } as const;
export const APP_MEDIA_DELETE_THROTTLE = { rateLimit: 10, burstLimit: 20 } as const;
// One address cannot hold it at 429 for every app: WAF's per-address preflight rule (WAF_MEDIA_PREFLIGHT_RATE_LIMIT,
// 1/s) means filling it takes ~20 addresses (after the access review of 3.18 try 3).
export const APP_MEDIA_PREFLIGHT_THROTTLE = { rateLimit: 20, burstLimit: 40 } as const;
/** The media function: 512 MB for a 4 MB body (base64 text, decoded copy, stripped copy) and faster CPU. */
export const APP_MEDIA_MEMORY_MB = 512;
/**
 * 25 s: two S3 attempts of at most 1 s + 8 s (platform/api/handlers/app-media.ts S3_TIMEOUTS) plus the table calls,
 * under API Gateway's 30 s.
 */
export const APP_MEDIA_TIMEOUT_SECONDS = 25;

/**
 * Route throttles for the AI tasks (ticket 3.21), for all apps together (please veto). The budgets ($1 per app, $10 for
 * all apps a day) cap what the AI costs; the throttles cap the requests and the functions running at once (a call may
 * run up to APP_AI_TIMEOUT_SECONDS). Try 3 (chosen by Franck 2026-11-27): POST 2/s (burst
 * 10) and OPTIONS 10/s (burst 20), down from 5/s and 20/s, which more than halves the worst-case cost of requests at the
 * cap (docs/decisions.md "(3.21) Cost"); a room of 45 still tags a photo each within ~20 s (the first 10 at once).
 */
export const APP_AI_THROTTLE = { rateLimit: 2, burstLimit: 10 } as const;
export const APP_AI_PREFLIGHT_THROTTLE = { rateLimit: 10, burstLimit: 20 } as const;
export const APP_AI_MEMORY_MB = 512;
/**
 * 28 s, under API Gateway's 30 s (try 2): every paid step and what follows it ends by REQUEST_DEADLINE_MS (26 s) after
 * the request started (platform/api/app-ai/ai.ts): a model call is aborted at the deadline less one settlement (5.5 s) and
 * starts only with 8 s for it; the request that starts a Transcribe job polls only while one poll (2 s + 3 s) and the
 * reading and clean-up (4 s + 3 s + 4 s) still fit; every S3 and Transcribe call is one attempt aborted at 4 s and 3 s,
 * every table call 2 attempts of 1 s + 1.5 s. The 2 s left cover the log line.
 */
export const APP_AI_TIMEOUT_SECONDS = 28;

/** Ticket 3.32: the router's paths (any method; platform/api/app-server/router.ts APP_SERVER_ROUTES). */
export const APP_SERVER_PATHS = ["/api/apps/{nickname}/server", "/api/apps/{nickname}/server/{proxy+}"] as const;
/** Ticket 3.32: the router waits for the app's 10 s, plus its own work. */
export const APP_SERVERS_ROUTER_TIMEOUT_SECONDS = 15;
/** Ticket 3.32: the tick lists the apps and starts their schedules (without waiting for them). */
export const APP_SCHEDULES_TIMEOUT_SECONDS = 30;
/** Ticket 3.32: the tick's period, the schedules' shortest. */
export const APP_SCHEDULES_EXPRESSION = "cron(0/15 * * * ? *)";

/** The protected participant routes (ticket 1.5), all served by one function behind one session check. */
export const PARTICIPANT_ROUTES = [
  { path: "/api/me", method: HttpMethod.GET },
  { path: "/api/me/nickname", method: HttpMethod.POST },
  { path: "/api/participants/{id}", method: HttpMethod.GET },
  // Ticket 3.1: deletes the caller's own session and clears its cookie (ticket 3.26 removed 3.24's `/api/app-tokens`).
  { path: "/api/sign-out", method: HttpMethod.POST },
] as const;

/** The admin routes (ticket 3.2; Stop and Resume from 3.5), served by their own function: the only role that may write `SETTINGS`. */
export const ADMIN_ROUTES = [
  { path: "/api/admin/settings", method: HttpMethod.GET },
  { path: "/api/admin/settings", method: HttpMethod.PUT },
  { path: "/api/admin/stop", method: HttpMethod.POST },
  { path: "/api/admin/resume", method: HttpMethod.POST },
  // Ticket 3.21: the switch "Apps may use AI".
  { path: "/api/admin/app-ai", method: HttpMethod.PUT },
  // Ticket 3.32 try 2: the switch "Apps may run server code" (off by default).
  { path: "/api/admin/app-servers", method: HttpMethod.PUT },
  // Ticket 3.34: the company's email domains apps may email (none by default).
  { path: "/api/admin/app-email-domains", method: HttpMethod.PUT },
] as const;

/**
 * The facilitator routes (ticket 3.10), served by their own function: the dashboard's list, a participant's conversation
 * log and the actions, a participant named by nickname (platform/api/facilitator/facilitator.ts).
 */
export const FACILITATOR_ROUTES = [
  { path: "/api/facilitator/participants", method: HttpMethod.GET },
  { path: "/api/facilitator/participants/{nickname}/conversation", method: HttpMethod.GET },
  { path: "/api/facilitator/participants/{nickname}/retry", method: HttpMethod.POST },
  { path: "/api/facilitator/participants/{nickname}/pause", method: HttpMethod.POST },
  { path: "/api/facilitator/participants/{nickname}/resume", method: HttpMethod.POST },
  { path: "/api/facilitator/participants/{nickname}/budget", method: HttpMethod.POST },
  { path: "/api/facilitator/participants/{nickname}/flag/approve", method: HttpMethod.POST },
  { path: "/api/facilitator/participants/{nickname}/flag/reject", method: HttpMethod.POST },
  // Ticket 3.34: "Turn sending back on" for an app whose emails bounced or were reported as spam.
  { path: "/api/facilitator/apps/{nickname}/email-on", method: HttpMethod.POST },
] as const;

/**
 * Ticket 3.31: the Secrets form's routes, served by their own function (never the conversation function): the caller's
 * app's secrets, and saving or removing one (the value goes to SSM only).
 */
export const SECRETS_ROUTES = [
  { path: "/api/secrets", method: HttpMethod.GET },
  { path: "/api/secrets/{name}", method: HttpMethod.PUT },
  { path: "/api/secrets/{name}", method: HttpMethod.DELETE },
] as const;

/** The protected conversation routes (ticket 1.7; history and step from 1.8; spec and approve from 1.9), served by one function. */
export const CONVERSATION_ROUTES = [
  { path: "/api/conversation/messages", method: HttpMethod.POST },
  { path: "/api/conversation/messages/{id}", method: HttpMethod.GET },
  { path: "/api/conversation", method: HttpMethod.GET },
  { path: "/api/conversation/step", method: HttpMethod.POST },
  { path: "/api/conversation/spec", method: HttpMethod.GET },
  { path: "/api/conversation/spec/approve", method: HttpMethod.POST },
  // Ticket 2.7: the caller's own build (the step 3 page polls it from ticket 2.10).
  { path: "/api/build", method: HttpMethod.GET },
  // Ticket 3.5: the workshop's state (paused or not), asked every 30 s by every signed-in screen (one SETTINGS read).
  { path: "/api/status", method: HttpMethod.GET },
  // Ticket 3.6: Build this change and Not this one, on the caller's proposed version.
  { path: "/api/conversation/change/build", method: HttpMethod.POST },
  { path: "/api/conversation/change/discard", method: HttpMethod.POST },
  // Ticket 3.9: Rebuild from my repository.
  { path: "/api/conversation/change/rebuild", method: HttpMethod.POST },
  // Ticket 3.15: Rebuild with my edits.
  { path: "/api/conversation/change/edit", method: HttpMethod.POST },
  // Ticket 3.26: New edit link (the caller's own app).
  { path: "/api/build/edit-link", method: HttpMethod.POST },
] as const;

/**
 * The data API for participants' apps (ticket 2.4), one function. `OPTIONS` is a route of its own:
 * the HTTP API has no CORS configuration, so the function answers the preflight itself (with
 * `Access-Control-Allow-Origin: *`), like every other answer of this path.
 */
export const APP_DATA_PATH = "/api/apps/{nickname}/data/{key}";
export const APP_DATA_METHODS = [HttpMethod.GET, HttpMethod.PUT, HttpMethod.DELETE, HttpMethod.OPTIONS] as const;

/** The media API for apps (ticket 3.18), one function; `OPTIONS` is its own route, as for the data API. */
export const APP_MEDIA_PATH = "/api/apps/{nickname}/media/{id}";
export const APP_MEDIA_METHODS = [HttpMethod.PUT, HttpMethod.DELETE, HttpMethod.OPTIONS] as const;

/** The AI tasks for apps (ticket 3.21), one function; `OPTIONS` is its own route, as for the data API. */
export const APP_AI_PATH = "/api/apps/{nickname}/ai";
export const APP_AI_METHODS = [HttpMethod.POST, HttpMethod.OPTIONS] as const;

/**
 * Ticket 3.34: apps' emails (server code only, so no `OPTIONS`: no browser calls it). Every accepted request holds the
 * function ANSWER_AFTER_MS (3 s), like the sign-in code route, so the throttle is that route's: 5/s (burst 10) for all
 * apps together; each app's 50 a day and the running-cost caps bound what it costs (please veto).
 */
export const APP_EMAIL_PATH = "/api/apps/{nickname}/email";
export const APP_EMAIL_THROTTLE = { rateLimit: 5, burstLimit: 10 } as const;
/** The event function: one count and maybe one put, each 2 table attempts of at most 2.5 s. */
export const APP_EMAIL_EVENTS_TIMEOUT_SECONDS = 10;

/**
 * The AI worker's timeout (ticket 1.7): a guardrail call and an answer of up to 2000 tokens fit with
 * room; the AI calls are cut off 30 s before it, so the outcome is always stored.
 */
export const AI_WORKER_TIMEOUT_SECONDS = 300;
/**
 * Just above the worker's timeout, so SQS delivers a crashed job again while its message is still
 * pending: the last of AI_QUEUE_MAX_RECEIVES runs starts by about 2 x 330 s and ends by about 960 s,
 * within the platform's STALE_PENDING_SECONDS (1200 s; tested). AWS's advice of six times the timeout
 * is for batches with partial retries; with batch size 1 and maxConcurrency there is no such case.
 */
export const AI_QUEUE_VISIBILITY_SECONDS = AI_WORKER_TIMEOUT_SECONDS + 30;
/** A job whose worker crashed this many times goes to the dead-letter queue. */
export const AI_QUEUE_MAX_RECEIVES = 3;
/** At most this many workers at once (AWS's minimum is 2), so a burst of messages queues instead of hitting Bedrock throttling. */
export const AI_WORKER_MAX_CONCURRENCY = 5;

/** The model the AI worker may call: the EU inference profile and the foundation model it routes to in each EU region. */
export const BEDROCK_INVOKE_RESOURCES = [
  `arn:aws:bedrock:${REGION}:${ACCOUNT}:inference-profile/${MODEL_ID}`,
  `arn:aws:bedrock:eu-*::foundation-model/${FOUNDATION_MODEL_ID}`,
] as const;

/** The model the AI tasks for apps may call (ticket 3.21): Haiku 4.5's EU profile and the foundation model behind it. */
export const APP_AI_BEDROCK_INVOKE_RESOURCES = [
  `arn:aws:bedrock:${REGION}:${ACCOUNT}:inference-profile/${APP_AI_MODEL_ID}`,
  `arn:aws:bedrock:eu-*::foundation-model/${APP_AI_FOUNDATION_MODEL_ID}`,
] as const;

/** The Transcribe jobs the AI function may read and delete (ticket 3.21): its own names, in eu-central-1. */
export const APP_AI_TRANSCRIPTION_JOBS = `arn:aws:transcribe:${REGION}:${ACCOUNT}:transcription-job/${APP_AI_TRANSCRIPTION_JOB_PREFIX}*`;

/** The launch queue (builds stack, ticket 2.7), named by its fixed ARN: the AI worker is its one sender. */
export const BUILD_QUEUE_ARN = `arn:aws:sqs:${REGION}:${ACCOUNT}:${BUILD_QUEUE_NAME}`;

/** The TTL attribute (epoch seconds) of sign-in codes and sessions. */
export const TTL_ATTRIBUTE = "expiresAt";

/**
 * The workshop's data and API (ticket 1.1): the single DynamoDB table, the HTTP
 * API and its Lambda functions. Pages and API share the workshop origin from
 * ticket 1.2 (CloudFront sends /api/* here), so the API has no CORS configuration; only the data API
 * for apps (ticket 2.4) answers CORS, from its own function.
 */
export class ApiStack extends Stack {
  readonly table: Table;
  readonly api: HttpApi;

  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);

    // Single-table design, key scheme in platform/api/types.ts.
    this.table = new Table(this, "Data", {
      tableName: TABLE_NAME,
      partitionKey: { name: "pk", type: AttributeType.STRING },
      sortKey: { name: "sk", type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      encryption: TableEncryption.DEFAULT,
      timeToLiveAttribute: TTL_ATTRIBUTE,
      // Participants' work lives here: kept when the stack is deleted, and the
      // table cannot be deleted by a direct API call either.
      removalPolicy: RemovalPolicy.RETAIN,
      deletionProtection: true,
    });
    // Ticket 3.10: the one secondary index, sparse: keyed by `listType`, which only profiles, conversations, usage totals and
    // builds carry, for the facilitators' list (a Query per kind, never a Scan; the allow-list is never in it).
    // INCLUDE only what a dashboard row needs (never `email`, a message's text or a spec); only the facilitator role may
    // query it, and only the types FACILITATOR_INDEX_TYPES.
    this.table.addGlobalSecondaryIndex({
      indexName: BY_TYPE_INDEX_NAME,
      partitionKey: { name: BY_TYPE_INDEX_KEY, type: AttributeType.STRING },
      projectionType: ProjectionType.INCLUDE,
      nonKeyAttributes: [...BY_TYPE_INDEX_ATTRIBUTES],
    });

    this.api = new HttpApi(this, "Api", {
      apiName: API_NAME,
      description: "SSD Workshop API (routes under /api/)",
      // The stage is added below, with throttling.
      createDefaultStage: false,
    });
    const stage = this.api.addStage("DefaultStage", {
      stageName: "$default",
      autoDeploy: true,
      throttle: API_THROTTLE,
    });

    const health = workshopFunction(this, "Health", HEALTH_FUNCTION_NAME, "health.ts");
    this.api.addRoutes({
      path: "/api/health",
      methods: [HttpMethod.GET],
      // Adds the invoke permission with the API's execute-api ARN as source.
      integration: new HttpLambdaIntegration("HealthIntegration", health),
    });

    // Ticket 1.4: emails a sign-in code. Reachable without sign-in, so its table rights stay in
    // the `EMAIL#*` partitions: GetItem (allow-list, codes, counter) and PutItem of the CODE and
    // CODE_REQUESTS attribute names only. It sends from the workshop address only, through the
    // workshop's identities and configuration set. 512 MB keeps scrypt fast and predictable; the
    // answer goes out at 3 s, well inside the 10 s timeout.
    const signInCode = workshopFunction(this, "SignInCode", SIGN_IN_CODE_FUNCTION_NAME, "sign-in-code.ts", 512);
    const emailPartitions = { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["EMAIL#*"] } };
    signInCode.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [this.table.tableArn],
        conditions: emailPartitions,
      }),
    );
    signInCode.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:PutItem"],
        resources: [this.table.tableArn],
        conditions: {
          ...emailPartitions,
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...SIGN_IN_CODE_PUT_ATTRIBUTES] },
        },
      }),
    );
    signInCode.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["ses:SendEmail"],
        resources: [...SES_SEND_RESOURCES],
        conditions: { StringEquals: { "ses:FromAddress": SENDER_ADDRESS } },
      }),
    );
    const signInCodeRoutes = this.api.addRoutes({
      path: "/api/sign-in/code",
      methods: [HttpMethod.POST],
      integration: new HttpLambdaIntegration("SignInCodeIntegration", signInCode),
    });

    // Ticket 1.5: checks a code and starts a session. Reachable without sign-in. In `EMAIL#*` it
    // reads (allow-list, codes), updates only `attempts`, `version` and `participantId`, and deletes
    // (the used or burned codes item); in `PARTICIPANT#*` it updates only the profile's attributes
    // (never `nickname`); in `SESSION#*` it puts only the session's. 512 MB for scrypt, as 1.4.
    const signInVerify = workshopFunction(this, "SignInVerify", SIGN_IN_VERIFY_FUNCTION_NAME, "sign-in-verify.ts", 512);
    signInVerify.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [this.table.tableArn],
        conditions: emailPartitions,
      }),
    );
    signInVerify.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:UpdateItem"],
        resources: [this.table.tableArn],
        conditions: {
          ...emailPartitions,
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...SIGN_IN_VERIFY_EMAIL_UPDATE_ATTRIBUTES] },
        },
      }),
    );
    signInVerify.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:DeleteItem"],
        resources: [this.table.tableArn],
        conditions: emailPartitions,
      }),
    );
    signInVerify.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:UpdateItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["PARTICIPANT#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...SIGN_IN_VERIFY_PROFILE_UPDATE_ATTRIBUTES] },
        },
      }),
    );
    signInVerify.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:PutItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["SESSION#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...SIGN_IN_VERIFY_SESSION_PUT_ATTRIBUTES] },
        },
      }),
    );
    const signInVerifyRoutes = this.api.addRoutes({
      path: "/api/sign-in/verify",
      methods: [HttpMethod.POST],
      integration: new HttpLambdaIntegration("SignInVerifyIntegration", signInVerify),
    });

    // Ticket 1.5: the protected participant routes. It reads sessions and profiles, puts nickname
    // claims (only their attributes) and updates only a profile's `nickname` and `step`; the claim
    // and the profile update go in one transaction, authorized item by item.
    const participant = workshopFunction(this, "Participant", PARTICIPANT_FUNCTION_NAME, "participant.ts");
    participant.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [this.table.tableArn],
        conditions: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["SESSION#*", "PARTICIPANT#*"] } },
      }),
    );
    participant.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:PutItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["NICK#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...PARTICIPANT_NICK_PUT_ATTRIBUTES] },
        },
      }),
    );
    participant.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:UpdateItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["PARTICIPANT#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...PARTICIPANT_PROFILE_UPDATE_ATTRIBUTES] },
        },
      }),
    );
    addSessionCheckRights(participant, this.table);
    // One invoke permission for the function, scoped to this API (`<api id>/*/*/*`) instead of one
    // per route: CDK's per-route source ARN would hold `{id}` literally for the path parameter route.
    const participantIntegration = new HttpLambdaIntegration("ParticipantIntegration", participant, {
      scopePermissionToRoute: false,
    });
    for (const route of PARTICIPANT_ROUTES) {
      this.api.addRoutes({ path: route.path, methods: [route.method], integration: participantIntegration });
    }

    // Ticket 3.2: the admin routes. Reads sessions and profiles (the session check) and the `SETTINGS` item, and
    // updates only the settings' listed attribute names there (no PutItem, so the item is never replaced or emptied).
    // The admin check is in the code (the role comes from the allow-list); no other role may write `SETTINGS`.
    const admin = workshopFunction(this, "Admin", ADMIN_FUNCTION_NAME, "admin.ts");
    admin.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [this.table.tableArn],
        conditions: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["SESSION#*", "PARTICIPANT#*", SETTINGS_PARTITION] } },
      }),
    );
    admin.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:UpdateItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringEquals": {
            "dynamodb:LeadingKeys": [SETTINGS_PARTITION],
            "dynamodb:Attributes": [...SETTINGS_UPDATE_ATTRIBUTES],
          },
          StringEqualsIfExists: { "dynamodb:ReturnValues": ["NONE"] },
        },
      }),
    );
    addSessionCheckRights(admin, this.table);
    const adminIntegration = new HttpLambdaIntegration("AdminIntegration", admin, { scopePermissionToRoute: false });
    for (const route of ADMIN_ROUTES) {
      this.api.addRoutes({ path: route.path, methods: [route.method], integration: adminIntegration });
    }

    // Ticket 1.7: the conversation. The routes' function stores a message and hands its ids to the
    // AI worker through a queue (a function may not invoke another: the boundary has no
    // lambda:InvokeFunction). Both update only listed attribute names in `PARTICIPANT#*`, never put.
    const aiDeadLetters = new Queue(this, "AiMessagesDlq", {
      queueName: AI_DLQ_NAME,
      encryption: QueueEncryption.SQS_MANAGED,
      retentionPeriod: Duration.days(14),
    });
    const aiQueue = new Queue(this, "AiMessages", {
      queueName: AI_QUEUE_NAME,
      encryption: QueueEncryption.SQS_MANAGED,
      visibilityTimeout: Duration.seconds(AI_QUEUE_VISIBILITY_SECONDS),
      retentionPeriod: Duration.days(1),
      deadLetterQueue: { queue: aiDeadLetters, maxReceiveCount: AI_QUEUE_MAX_RECEIVES },
    });

    const participantPartitions = { "dynamodb:LeadingKeys": ["PARTICIPANT#*"] };
    const conversation = workshopFunction(this, "Conversation", CONVERSATION_FUNCTION_NAME, "conversation.ts");
    // Ticket 2.7: also reads builds (`GET /api/build` answers only a build whose participantId is the caller).
    conversation.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [this.table.tableArn],
        conditions: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["SESSION#*", "PARTICIPANT#*", "BUILD#*"] } },
      }),
    );
    // The page's history (ticket 1.8): a Query of the caller's own partition (requireSession picks it).
    conversation.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:Query"],
        resources: [this.table.tableArn],
        conditions: { "ForAllValues:StringLike": participantPartitions },
      }),
    );
    // Ticket 3.4: `GET /api/build` counts the queued builds ahead of the caller's: a count only (`Select` COUNT).
    conversation.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:Query"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [BUILD_QUEUE_PARTITION], "dynamodb:Attributes": [...QUEUE_COUNT_ATTRIBUTES] },
          StringEquals: { "dynamodb:Select": "COUNT" },
        },
      }),
    );
    conversation.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:UpdateItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": participantPartitions,
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...CONVERSATION_UPDATE_ATTRIBUTES] },
        },
      }),
    );
    conversation.addToRolePolicy(
      new PolicyStatement({ effect: Effect.ALLOW, actions: ["sqs:SendMessage"], resources: [aiQueue.queueArn] }),
    );
    // Ticket 3.3: `GET /api/conversation` answers the budget left, so it reads the settings' caps (projected).
    addSettingsReadRights(conversation, this.table);
    addSessionCheckRights(conversation, this.table);
    // Ticket 3.26: edit links. `GET /api/build` reads the caller's app's edit link (`APPEDIT#*`: the secret, its hash and
    // the builder, projected) and makes it once (a put of the per-app item and of its lookup item `APPTOKEN#*`, each only
    // if absent); New edit link updates the per-app item, puts the new lookup item and deletes the old one. Both check
    // the builder's profile's `role` (ConditionCheckItem). Nothing returns an item. No other role reads `APPEDIT#*`.
    conversation.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["APPEDIT#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_EDIT_READ_ATTRIBUTES] },
          StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
        },
      }),
    );
    conversation.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:PutItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["APPEDIT#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_EDIT_PUT_ATTRIBUTES] },
          StringEqualsIfExists: { "dynamodb:ReturnValues": ["NONE"] },
        },
      }),
    );
    conversation.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:UpdateItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["APPEDIT#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_EDIT_UPDATE_ATTRIBUTES] },
          StringEqualsIfExists: { "dynamodb:ReturnValues": ["NONE"] },
        },
      }),
    );
    conversation.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:PutItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["APPTOKEN#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_EDIT_TOKEN_PUT_ATTRIBUTES] },
          StringEqualsIfExists: { "dynamodb:ReturnValues": ["NONE"] },
        },
      }),
    );
    conversation.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:DeleteItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["APPTOKEN#*"] },
          StringEqualsIfExists: { "dynamodb:ReturnValues": ["NONE"] },
        },
      }),
    );
    conversation.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:ConditionCheckItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["PARTICIPANT#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_EDIT_PROFILE_CHECK_ATTRIBUTES] },
        },
      }),
    );
    // One invoke permission scoped to this API, as for the participant routes (path parameter route).
    const conversationIntegration = new HttpLambdaIntegration("ConversationIntegration", conversation, {
      scopePermissionToRoute: false,
    });
    for (const route of CONVERSATION_ROUTES) {
      this.api.addRoutes({ path: route.path, methods: [route.method], integration: conversationIntegration });
    }

    const worker = workshopFunction(this, "AiWorker", AI_WORKER_FUNCTION_NAME, "ai-worker.ts", 256, AI_WORKER_TIMEOUT_SECONDS);
    worker.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem", "dynamodb:Query"],
        resources: [this.table.tableArn],
        conditions: { "ForAllValues:StringLike": participantPartitions },
      }),
    );
    worker.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:UpdateItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": participantPartitions,
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...AI_WORKER_UPDATE_ATTRIBUTES] },
        },
      }),
    );
    // Ticket 2.7: a passed readiness check creates the build record (UpdateItem only, its listed attribute names, only
    // if absent by the code's condition) and sends its id to the launch queue.
    worker.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:UpdateItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["BUILD#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...AI_WORKER_BUILD_UPDATE_ATTRIBUTES] },
          StringEqualsIfExists: { "dynamodb:ReturnValues": [...ATTRIBUTE_LIMITED_RETURN_VALUES] },
        },
      }),
    );
    // Ticket 3.6: the change build's transaction checks that the build it follows is live or failed (nothing running).
    worker.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:ConditionCheckItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["BUILD#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...AI_WORKER_BUILD_CHECK_ATTRIBUTES] },
        },
      }),
    );
    // Ticket 3.3: the AI budget check before each AI call reads the settings' caps (projected; its spend and extra
    // budget come from the participant's own partition above).
    addSettingsReadRights(worker, this.table);
    worker.addToRolePolicy(
      new PolicyStatement({ effect: Effect.ALLOW, actions: ["bedrock:InvokeModel"], resources: [...BEDROCK_INVOKE_RESOURCES] }),
    );
    worker.addToRolePolicy(new PolicyStatement({ effect: Effect.ALLOW, actions: ["sqs:SendMessage"], resources: [BUILD_QUEUE_ARN] }));
    // Ticket 3.5: a job held by the global Stop goes back on the worker's own queue (with a delay), so the message stays
    // answerable after Resume without growing the queue's receive count.
    worker.addToRolePolicy(new PolicyStatement({ effect: Effect.ALLOW, actions: ["sqs:SendMessage"], resources: [aiQueue.queueArn] }));
    // One job per invocation, at most AI_WORKER_MAX_CONCURRENCY at once; the source grants the role the
    // consume rights on this queue only.
    worker.addEventSource(new SqsEventSource(aiQueue, { batchSize: 1, maxConcurrency: AI_WORKER_MAX_CONCURRENCY }));

    // Ticket 3.10: the facilitator routes. Reads sessions, profiles, conversations and messages (`PARTICIPANT#*`), a
    // nickname's participant id and a build's status (projected), lists by type through the index (projected, four
    // types only), puts Retry requests (`BUILD_RETRIES`), and updates in `PARTICIPANT#*` only the names Pause, Add budget,
    // Retry's note and a flag's decision need. The facilitator check is in the code (the role comes from the allow-list).
    const facilitator = workshopFunction(this, "Facilitator", FACILITATOR_FUNCTION_NAME, "facilitator.ts");
    facilitator.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem", "dynamodb:Query"],
        resources: [this.table.tableArn],
        conditions: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["PARTICIPANT#*"] } },
      }),
    );
    facilitator.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [this.table.tableArn],
        conditions: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["SESSION#*"] } },
      }),
    );
    for (const [prefix, names] of [
      ["NICK#*", FACILITATOR_NICK_READ_ATTRIBUTES],
      ["BUILD#*", FACILITATOR_BUILD_READ_ATTRIBUTES],
    ] as const) {
      facilitator.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["dynamodb:GetItem"],
          resources: [this.table.tableArn],
          conditions: {
            "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [prefix] },
            "ForAllValues:StringEquals": { "dynamodb:Attributes": [...names] },
            StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
          },
        }),
      );
    }
    // The index: a Query only, for the four types only (the index's partition key, `listType`, is the LeadingKeys value; the
    // Null guard refuses a request without one), projected.
    facilitator.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:Query"],
        resources: [`${this.table.tableArn}/index/${BY_TYPE_INDEX_NAME}`],
        conditions: {
          "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [...FACILITATOR_INDEX_TYPES], "dynamodb:Attributes": [...FACILITATOR_INDEX_READ_ATTRIBUTES] },
          Null: { "dynamodb:LeadingKeys": "false" },
          StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
        },
      }),
    );
    facilitator.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:Query"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [BUILD_RETRIES_PARTITION], "dynamodb:Attributes": [...RETRY_REQUEST_ATTRIBUTES] },
          StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
        },
      }),
    );
    facilitator.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:PutItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [BUILD_RETRIES_PARTITION], "dynamodb:Attributes": [...RETRY_REQUEST_ATTRIBUTES] },
          StringEqualsIfExists: { "dynamodb:ReturnValues": ["NONE"] },
        },
      }),
    );
    facilitator.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:UpdateItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": participantPartitions,
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...FACILITATOR_PARTICIPANT_UPDATE_ATTRIBUTES] },
          StringEqualsIfExists: { "dynamodb:ReturnValues": [...ATTRIBUTE_LIMITED_RETURN_VALUES] },
        },
      }),
    );
    // Ticket 3.34: "Turn sending back on" deletes an app's email `STOP` item (only while it exists; nothing returned).
    facilitator.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:DeleteItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [...APP_EMAIL_LEADING_KEYS] },
          StringEqualsIfExists: { "dynamodb:ReturnValues": ["NONE"] },
        },
      }),
    );
    // An approved flag goes to the AI worker, exactly as `npm run flags -- approve` sends it.
    facilitator.addToRolePolicy(new PolicyStatement({ effect: Effect.ALLOW, actions: ["sqs:SendMessage"], resources: [aiQueue.queueArn] }));
    addSettingsReadRights(facilitator, this.table);
    addSessionCheckRights(facilitator, this.table);
    const facilitatorIntegration = new HttpLambdaIntegration("FacilitatorIntegration", facilitator, { scopePermissionToRoute: false });
    for (const route of FACILITATOR_ROUTES) {
      this.api.addRoutes({ path: route.path, methods: [route.method], integration: facilitatorIntegration });
    }

    // Ticket 2.4: the data API for apps, reachable without sign-in by anyone with an app's address.
    // It reads the live marker (`APP#*`, written only by the deployer) and the app's data
    // (`APPDATA#*`), and puts, updates and deletes only in `APPDATA#*`, naming only the data items'
    // attribute names: it can neither make an app live nor take one off, nor touch other items.
    const appData = workshopFunction(this, "AppData", APP_DATA_FUNCTION_NAME, "app-data.ts");
    appData.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [this.table.tableArn],
        conditions: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["APP#*", "APPDATA#*"] } },
      }),
    );
    appData.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["APPDATA#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_DATA_WRITE_ATTRIBUTES] },
        },
      }),
    );
    // Ticket 3.24 (3.26: edit links): the write check reads a lookup item by its hash (`app`, `nickname` and `kind` only,
    // with a projection); nothing else in `APPTOKEN#*`, and nothing at all in `APPEDIT#*` (the secrets).
    appData.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["APPTOKEN#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_TOKEN_READ_ATTRIBUTES] },
          StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
        },
      }),
    );
    // Ticket 3.32 try 2: the write check also accepts the app's server key (its hash on the app's registry item).
    appData.addToRolePolicy(appServerKeyRead(this.table));
    // Ticket 3.33: each write's estimated cost on the app's running-cost figure.
    appData.addToRolePolicy(appCostWrites(this.table));
    // One invoke permission scoped to this API (path parameter route, as for the participant routes).
    const appDataRoutes = this.api.addRoutes({
      path: APP_DATA_PATH,
      methods: [...APP_DATA_METHODS],
      integration: new HttpLambdaIntegration("AppDataIntegration", appData, { scopePermissionToRoute: false }),
    });

    // Ticket 3.18: the media API for apps, reachable by anyone with an app's address, writing only with an app write
    // token. It reads the live marker (`APP#*`, also as a transaction's ConditionCheck), app write tokens (projected) and
    // its own `APPMEDIA#*` items (projected), writes only in `APPMEDIA#*` with the media items' attribute names, and puts
    // and deletes objects only under `app-media/` in the media bucket (whose policy refuses every other writer).
    const appMedia = workshopFunction(this, "AppMedia", APP_MEDIA_FUNCTION_NAME, "app-media.ts", APP_MEDIA_MEMORY_MB, APP_MEDIA_TIMEOUT_SECONDS);
    const projectedRead = (prefix: string, attributes: readonly string[]): PolicyStatement =>
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [prefix] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...attributes] },
          StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
        },
      });
    appMedia.addToRolePolicy(projectedRead("APP#*", APP_LIVE_READ_ATTRIBUTES));
    appMedia.addToRolePolicy(projectedRead("APPTOKEN#*", APP_TOKEN_READ_ATTRIBUTES));
    appMedia.addToRolePolicy(appServerKeyRead(this.table));
    // Ticket 3.33: each stored file's estimated cost on the app's running-cost figure.
    appMedia.addToRolePolicy(appCostWrites(this.table));
    appMedia.addToRolePolicy(projectedRead("APPMEDIA#*", APP_MEDIA_READ_ATTRIBUTES));
    appMedia.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:ConditionCheckItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["APP#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_LIVE_READ_ATTRIBUTES] },
        },
      }),
    );
    appMedia.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        // No DeleteItem (try 3): every end of a record is a tombstone (`deleted`), so the id is never freed.
        actions: ["dynamodb:PutItem", "dynamodb:UpdateItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["APPMEDIA#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_MEDIA_WRITE_ATTRIBUTES] },
          StringEqualsIfExists: { "dynamodb:ReturnValues": [...ATTRIBUTE_LIMITED_RETURN_VALUES] },
        },
      }),
    );
    appMedia.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["s3:PutObject", "s3:DeleteObject"],
        resources: [`arn:aws:s3:::${APP_MEDIA_BUCKET_NAME}/${APP_MEDIA_KEY_PREFIX}*`],
      }),
    );
    const appMediaRoutes = this.api.addRoutes({
      path: APP_MEDIA_PATH,
      methods: [...APP_MEDIA_METHODS],
      integration: new HttpLambdaIntegration("AppMediaIntegration", appMedia, { scopePermissionToRoute: false }),
    });

    // Ticket 3.21: the AI tasks for apps, reachable by anyone with an app's address, running only with an app write
    // token, the admin's switch on and the three day budgets unspent. It reads the live marker, app write tokens and the
    // settings (projected), reads and updates only the writer's day counter (`APPAI_WRITER#*`) and (ticket 3.33) the running-cost figures (`APPCOST#*`, `APPCOST_TOTAL`), invokes only Haiku
    // 4.5 through its EU profile, reads the media bucket's files and results, writes and deletes only results under
    // `transcripts/` (the bucket's policy refuses every other writer there), and runs only its own Transcribe jobs.
    const appAi = workshopFunction(this, "AppAi", APP_AI_FUNCTION_NAME, "app-ai.ts", APP_AI_MEMORY_MB, APP_AI_TIMEOUT_SECONDS);
    appAi.addToRolePolicy(projectedRead("APP#*", APP_LIVE_READ_ATTRIBUTES));
    appAi.addToRolePolicy(projectedRead("APPTOKEN#*", APP_TOKEN_READ_ATTRIBUTES));
    appAi.addToRolePolicy(appServerKeyRead(this.table));
    addSettingsReadRights(appAi, this.table);
    appAi.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [...APP_AI_LEADING_KEYS] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_AI_READ_ATTRIBUTES] },
          StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
        },
      }),
    );
    // Ticket 3.33: the app's and all apps' running-cost figures of the day, read before a reservation (projected).
    appAi.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [...APP_COST_LEADING_KEYS] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_COST_READ_ATTRIBUTES] },
          StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
        },
      }),
    );
    appAi.addToRolePolicy(appCostWrites(this.table));
    appAi.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:UpdateItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [...APP_AI_LEADING_KEYS] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_AI_WRITE_ATTRIBUTES] },
          StringEqualsIfExists: { "dynamodb:ReturnValues": [...ATTRIBUTE_LIMITED_RETURN_VALUES] },
        },
      }),
    );
    appAi.addToRolePolicy(new PolicyStatement({ effect: Effect.ALLOW, actions: ["bedrock:InvokeModel"], resources: [...APP_AI_BEDROCK_INVOKE_RESOURCES] }));
    appAi.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["s3:GetObject"],
        resources: [`arn:aws:s3:::${APP_MEDIA_BUCKET_NAME}/${APP_MEDIA_KEY_PREFIX}*`, `arn:aws:s3:::${APP_MEDIA_BUCKET_NAME}/${APP_AI_TRANSCRIPTS_PREFIX}*`],
      }),
    );
    appAi.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["s3:PutObject", "s3:DeleteObject"],
        resources: [`arn:aws:s3:::${APP_MEDIA_BUCKET_NAME}/${APP_AI_TRANSCRIPTS_PREFIX}*`],
      }),
    );
    // StartTranscriptionJob names no resource (Service Authorization Reference): Resource "*", limited to the media
    // bucket's `transcripts/` as its output. Transcribe reads the file and writes the result with this role's rights.
    appAi.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["transcribe:StartTranscriptionJob"],
        resources: ["*"],
        conditions: {
          StringEquals: { "aws:RequestedRegion": REGION, "transcribe:OutputBucketName": APP_MEDIA_BUCKET_NAME },
          StringLike: { "transcribe:OutputKey": `${APP_AI_TRANSCRIPTS_PREFIX}*` },
        },
      }),
    );
    appAi.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["transcribe:GetTranscriptionJob", "transcribe:DeleteTranscriptionJob"],
        resources: [APP_AI_TRANSCRIPTION_JOBS],
      }),
    );
    const appAiRoutes = this.api.addRoutes({
      path: APP_AI_PATH,
      methods: [...APP_AI_METHODS],
      integration: new HttpLambdaIntegration("AppAiIntegration", appAi, { scopePermissionToRoute: false }),
    });

    // Ticket 3.34: apps' emails. The route reads the app's server key hash (projected), the admin's switch and the
    // company's domains (`SETTINGS`, projected), allow-list entries (consistent, projected to `email`: the address it
    // already holds), its own `APPEMAIL#*` items (whether `STOP` exists; the day's count, one conditional ADD), and the
    // running-cost figures (ticket 3.33); it sends only from the workshop's sender through the configuration set.
    const appEmail = workshopFunction(this, "AppEmail", APP_EMAIL_FUNCTION_NAME, "app-email.ts");
    appEmail.addToRolePolicy(appServerKeyRead(this.table));
    addSettingsReadRights(appEmail, this.table);
    appEmail.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [SETTINGS_PARTITION], "dynamodb:Attributes": [...APP_EMAIL_SETTINGS_READ_ATTRIBUTES] },
          StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
        },
      }),
    );
    appEmail.addToRolePolicy(projectedRead("EMAIL#*", APP_EMAIL_ALLOW_READ_ATTRIBUTES));
    appEmail.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [...APP_EMAIL_LEADING_KEYS] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_EMAIL_ROUTE_READ_ATTRIBUTES] },
          StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
        },
      }),
    );
    appEmail.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:UpdateItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [...APP_EMAIL_LEADING_KEYS] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_EMAIL_ROUTE_UPDATE_ATTRIBUTES] },
          StringEqualsIfExists: { "dynamodb:ReturnValues": ["NONE"] },
        },
      }),
    );
    appEmail.addToRolePolicy(appCostWrites(this.table));
    appEmail.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["ses:SendEmail"],
        resources: [...SES_SEND_RESOURCES],
        conditions: { StringEquals: { "ses:FromAddress": SENDER_ADDRESS } },
      }),
    );
    const appEmailRoutes = this.api.addRoutes({
      path: APP_EMAIL_PATH,
      methods: [HttpMethod.POST],
      integration: new HttpLambdaIntegration("AppEmailIntegration", appEmail, { scopePermissionToRoute: false }),
    });

    // Ticket 3.34: SES's bounce and complaint events for apps' emails. The EventBridge rule is the access stack's
    // (APP_EMAIL_EVENTS_RULE_NAME: only it may name the `aws.ses` source); this function counts them per app in
    // `APPEMAIL#*` (ADD, the new count read back) and puts the app's `STOP` item (listed for the dashboard).
    const appEmailEvents = workshopFunction(this, "AppEmailEvents", APP_EMAIL_EVENTS_FUNCTION_NAME, "app-email-events.ts", 256, APP_EMAIL_EVENTS_TIMEOUT_SECONDS);
    appEmailEvents.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:UpdateItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [...APP_EMAIL_LEADING_KEYS] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_EMAIL_EVENT_UPDATE_ATTRIBUTES] },
          StringEqualsIfExists: { "dynamodb:ReturnValues": [...ATTRIBUTE_LIMITED_RETURN_VALUES] },
        },
      }),
    );
    appEmailEvents.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:PutItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [...APP_EMAIL_LEADING_KEYS] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_EMAIL_STOP_PUT_ATTRIBUTES] },
          StringEqualsIfExists: { "dynamodb:ReturnValues": ["NONE"] },
        },
      }),
    );
    // Only the access stack's rule, in this account, may invoke it.
    appEmailEvents.addPermission("FromEmailEventsRule", {
      principal: new ServicePrincipal("events.amazonaws.com"),
      sourceArn: APP_EMAIL_EVENTS_RULE_ARN,
      sourceAccount: ACCOUNT,
    });

    // Route-level throttles (L1 RouteSettings; the L2 stage has no per-route option). A route must
    // exist before the stage names it. No reserved concurrency: it takes from the account-wide pool.
    const cfnStage = stage.node.defaultChild as CfnStage;
    cfnStage.addPropertyOverride(`RouteSettings.${SIGN_IN_CODE_ROUTE_KEY}`, {
      ThrottlingRateLimit: SIGN_IN_CODE_THROTTLE.rateLimit,
      ThrottlingBurstLimit: SIGN_IN_CODE_THROTTLE.burstLimit,
    });
    cfnStage.addPropertyOverride(`RouteSettings.${SIGN_IN_VERIFY_ROUTE_KEY}`, {
      ThrottlingRateLimit: SIGN_IN_VERIFY_THROTTLE.rateLimit,
      ThrottlingBurstLimit: SIGN_IN_VERIFY_THROTTLE.burstLimit,
    });
    const appDataThrottles = [
      [HttpMethod.PUT, APP_DATA_WRITE_THROTTLE],
      [HttpMethod.DELETE, APP_DATA_WRITE_THROTTLE],
      [HttpMethod.GET, APP_DATA_READ_THROTTLE],
      [HttpMethod.OPTIONS, APP_DATA_PREFLIGHT_THROTTLE],
    ] as const;
    for (const [method, throttle] of appDataThrottles) {
      cfnStage.addPropertyOverride(`RouteSettings.${method} ${APP_DATA_PATH}`, {
        ThrottlingRateLimit: throttle.rateLimit,
        ThrottlingBurstLimit: throttle.burstLimit,
      });
    }
    const appMediaThrottles = [
      [HttpMethod.PUT, APP_MEDIA_UPLOAD_THROTTLE],
      [HttpMethod.DELETE, APP_MEDIA_DELETE_THROTTLE],
      [HttpMethod.OPTIONS, APP_MEDIA_PREFLIGHT_THROTTLE],
    ] as const;
    for (const [method, throttle] of appMediaThrottles) {
      cfnStage.addPropertyOverride(`RouteSettings.${method} ${APP_MEDIA_PATH}`, {
        ThrottlingRateLimit: throttle.rateLimit,
        ThrottlingBurstLimit: throttle.burstLimit,
      });
    }
    const appAiThrottles = [
      [HttpMethod.POST, APP_AI_THROTTLE],
      [HttpMethod.OPTIONS, APP_AI_PREFLIGHT_THROTTLE],
    ] as const;
    for (const [method, throttle] of appAiThrottles) {
      cfnStage.addPropertyOverride(`RouteSettings.${method} ${APP_AI_PATH}`, {
        ThrottlingRateLimit: throttle.rateLimit,
        ThrottlingBurstLimit: throttle.burstLimit,
      });
    }
    cfnStage.addPropertyOverride(`RouteSettings.POST ${APP_EMAIL_PATH}`, {
      ThrottlingRateLimit: APP_EMAIL_THROTTLE.rateLimit,
      ThrottlingBurstLimit: APP_EMAIL_THROTTLE.burstLimit,
    });
    for (const route of [...signInCodeRoutes, ...signInVerifyRoutes, ...appDataRoutes, ...appMediaRoutes, ...appAiRoutes, ...appEmailRoutes]) cfnStage.node.addDependency(route);

    // Ticket 3.31: the Secrets form. Reads sessions, profiles, the conversation and spec versions (GetItem only: which
    // secrets the spec names), runs the session check, keeps when each secret was set in `APPSECRET#*` (`pk`, `sk`,
    // `setAt` only; nothing returned), and writes and deletes the values as SSM SecureString parameters under
    // `/ssd-workshop/apps/`. It may not read a parameter back (no `ssm:GetParameter*`, and the boundary has none), and
    // needs no KMS right: the AWS-managed key `aws/ssm` lets every principal of the account use it through SSM.
    const secrets = workshopFunction(this, "Secrets", SECRETS_FUNCTION_NAME, "secrets.ts");
    secrets.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [this.table.tableArn],
        conditions: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["SESSION#*", "PARTICIPANT#*"] } },
      }),
    );
    addSessionCheckRights(secrets, this.table);
    secrets.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:Query"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["APPSECRET#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_SECRET_DATE_ATTRIBUTES] },
          StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
        },
      }),
    );
    secrets.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:PutItem", "dynamodb:DeleteItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["APPSECRET#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_SECRET_DATE_ATTRIBUTES] },
          StringEqualsIfExists: { "dynamodb:ReturnValues": ["NONE"] },
        },
      }),
    );
    secrets.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["ssm:PutParameter", "ssm:DeleteParameter"],
        resources: [`arn:aws:ssm:${REGION}:${ACCOUNT}:parameter${APP_SECRETS_PARAMETER_PATH}*`],
      }),
    );
    const secretsIntegration = new HttpLambdaIntegration("SecretsIntegration", secrets, { scopePermissionToRoute: false });
    for (const route of SECRETS_ROUTES) {
      this.api.addRoutes({ path: route.path, methods: [route.method], integration: secretsIntegration });
    }

    // Ticket 3.32: the router of apps' server code. It invokes only functions named `ssd-workshop-app-server-*` (which the
    // deployer makes, one per app) and reads edit links' lookup items (projected, as the data API) to tell the app's code
    // whether the caller holds the edit link. Nothing else: no SSM, no app data, no other function.
    const router = workshopFunction(this, "AppServers", APP_SERVERS_ROUTER_FUNCTION_NAME, "app-server.ts", 256, APP_SERVERS_ROUTER_TIMEOUT_SECONDS);
    router.addToRolePolicy(
      new PolicyStatement({ effect: Effect.ALLOW, actions: ["lambda:InvokeFunction"], resources: [`arn:aws:lambda:${REGION}:${ACCOUNT}:function:${APP_SERVER_ROLE_PREFIX}*`] }),
    );
    router.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["APPTOKEN#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_TOKEN_READ_ATTRIBUTES] },
          StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
        },
      }),
    );
    // Ticket 3.32 try 2: an app's server key's hash (its registry item, projected), and the admin's switch.
    router.addToRolePolicy(appServerKeyRead(this.table));
    addSettingsReadRights(router, this.table);
    // Ticket 3.33: the running-cost figures (reserve before the call, settle after).
    router.addToRolePolicy(appCostWrites(this.table));
    const routerIntegration = new HttpLambdaIntegration("AppServersIntegration", router, { scopePermissionToRoute: false });
    for (const path of APP_SERVER_PATHS) this.api.addRoutes({ path, methods: [HttpMethod.ANY], integration: routerIntegration });

    // Ticket 3.32: the schedule tick. Every 15 minutes EventBridge Scheduler drops `{"tick": <scheduled time>}` on its
    // queue (its role may only send there); the tick function lists `APPSERVERS` (projected), moves an app's `lastSlot`
    // forward (one conditional update) and starts due apps' functions without waiting.
    const tickQueue = new Queue(this, "AppSchedules", {
      queueName: APP_SCHEDULES_QUEUE_NAME,
      encryption: QueueEncryption.SQS_MANAGED,
      visibilityTimeout: Duration.seconds(APP_SCHEDULES_TIMEOUT_SECONDS + 10),
      // A tick older than one slot is dropped by the function anyway.
      retentionPeriod: Duration.minutes(15),
    });
    const tick = workshopFunction(this, "AppSchedulesTick", APP_SCHEDULES_FUNCTION_NAME, "app-schedules.ts", 256, APP_SCHEDULES_TIMEOUT_SECONDS);
    tick.addToRolePolicy(
      new PolicyStatement({ effect: Effect.ALLOW, actions: ["lambda:InvokeFunction"], resources: [`arn:aws:lambda:${REGION}:${ACCOUNT}:function:${APP_SERVER_ROLE_PREFIX}*`] }),
    );
    tick.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:Query"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": ["APPSERVERS"], "dynamodb:Attributes": [...APP_SCHEDULES_READ_ATTRIBUTES] },
          StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
        },
      }),
    );
    tick.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["dynamodb:UpdateItem"],
        resources: [this.table.tableArn],
        conditions: {
          "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": ["APPSERVERS"], "dynamodb:Attributes": [...APP_SCHEDULES_UPDATE_ATTRIBUTES] },
          StringEqualsIfExists: { "dynamodb:ReturnValues": ["NONE"] },
        },
      }),
    );
    // Ticket 3.32 try 2: the admin's switch "Apps may run server code".
    addSettingsReadRights(tick, this.table);
    // Ticket 3.33: the running-cost figures (each scheduled run's worst case, reserved before it starts).
    tick.addToRolePolicy(appCostWrites(this.table));
    tick.addEventSource(new SqsEventSource(tickQueue, { batchSize: 1, maxConcurrency: 2 }));
    const tickRole = new Role(this, "AppSchedulesSchedulerRole", {
      roleName: APP_SCHEDULES_SCHEDULER_ROLE_NAME,
      assumedBy: new ServicePrincipal("scheduler.amazonaws.com", {
        conditions: { StringEquals: { "aws:SourceAccount": ACCOUNT, "aws:SourceArn": `arn:aws:scheduler:${REGION}:${ACCOUNT}:schedule-group/default` } },
      }),
      description: "Sends the app schedules' tick to its queue every 15 minutes",
    });
    tickRole.addToPolicy(new PolicyStatement({ effect: Effect.ALLOW, actions: ["sqs:SendMessage"], resources: [tickQueue.queueArn] }));
    new CfnSchedule(this, "AppSchedulesTickSchedule", {
      name: APP_SCHEDULES_SCHEDULE_NAME,
      description: "SSD Workshop: run apps' schedules (every 15 minutes at most)",
      scheduleExpression: APP_SCHEDULES_EXPRESSION,
      flexibleTimeWindow: { mode: "OFF" },
      state: "ENABLED",
      target: { arn: tickQueue.queueArn, roleArn: tickRole.roleArn, input: '{"tick":"<aws.scheduler.scheduled-time>"}' },
    });

    new CfnOutput(this, "ApiEndpoint", {
      description: "The API's own endpoint (https://<api id>.execute-api.<region>.amazonaws.com)",
      value: this.api.apiEndpoint,
    });
  }
}

/**
 * Ticket 3.32 try 2: the write check's read of an app's server key hash: GetItem in the `APPSERVERS` partition of
 * `APP_SERVER_KEY_READ_ATTRIBUTES` only (projected), never the schedules' writes.
 */
export function appServerKeyRead(table: Table): PolicyStatement {
  return new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:GetItem"],
    resources: [table.tableArn],
    conditions: {
      "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": ["APPSERVERS"], "dynamodb:Attributes": [...APP_SERVER_KEY_READ_ATTRIBUTES] },
      StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
    },
  });
}

/**
 * A read of the `SETTINGS` item (ticket 3.3): GetItem in the `SETTINGS` partition of `SETTINGS_READ_ATTRIBUTES` only,
 * with a projection (`dynamodb:Select` `SPECIFIC_ATTRIBUTES`), never a write.
 */
export function addSettingsReadRights(fn: NodejsFunction, table: Table): void {
  fn.addToRolePolicy(
    new PolicyStatement({
      effect: Effect.ALLOW,
      actions: ["dynamodb:GetItem"],
      resources: [table.tableArn],
      conditions: {
        "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [SETTINGS_PARTITION], "dynamodb:Attributes": [...SETTINGS_READ_ATTRIBUTES] },
        StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
      },
    }),
  );
}

/**
 * What the one session check needs beyond reading `SESSION#*` and `PARTICIPANT#*` (ticket 3.1): the caller's
 * allow-list entry, re-read at every call (GetItem in `EMAIL#*` of `role`, `group` and `participantId` only, with a
 * projection, so never `email`), and deleting a session (sign-out, or a person no longer on the list).
 */
export function addSessionCheckRights(fn: NodejsFunction, table: Table): void {
  fn.addToRolePolicy(
    new PolicyStatement({
      effect: Effect.ALLOW,
      actions: ["dynamodb:GetItem"],
      resources: [table.tableArn],
      conditions: {
        "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["EMAIL#*"] },
        "ForAllValues:StringEquals": { "dynamodb:Attributes": [...SESSION_ALLOW_READ_ATTRIBUTES] },
        StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
      },
    }),
  );
  fn.addToRolePolicy(
    new PolicyStatement({
      effect: Effect.ALLOW,
      actions: ["dynamodb:DeleteItem"],
      resources: [table.tableArn],
      // The store's delete returns nothing (ticket 3.1 try 2): never the old session item (`ALL_OLD`).
      conditions: {
        "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["SESSION#*"] },
        StringEqualsIfExists: { "dynamodb:ReturnValues": ["NONE"] },
      },
    }),
  );
}

/**
 * A Node.js 22 arm64 function bundled by esbuild from platform/api/handlers, with
 * its own named role (only the right to write its logs; the caller adds what the
 * function needs; the app's aspect adds the path and boundary) and its own named log group with two weeks of retention.
 */
/**
 * Ticket 3.33: UpdateItem (also inside transactions) of the running-cost figures only (`APPCOST#*`, `APPCOST_TOTAL`),
 * naming only APP_COST_WRITE_ATTRIBUTES and returning nothing outside them. Given to APP_COST_WRITER_FUNCTIONS only.
 */
export function appCostWrites(table: { tableArn: string }): PolicyStatement {
  return new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:UpdateItem"],
    resources: [table.tableArn],
    conditions: {
      "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [...APP_COST_LEADING_KEYS] },
      "ForAllValues:StringEquals": { "dynamodb:Attributes": [...APP_COST_WRITE_ATTRIBUTES] },
      StringEqualsIfExists: { "dynamodb:ReturnValues": [...ATTRIBUTE_LIMITED_RETURN_VALUES] },
    },
  });
}

export function workshopFunction(
  scope: Construct,
  id: string,
  name: string,
  entry: string,
  memorySize = 256,
  timeoutSeconds = 10,
  commandHooks?: ICommandHooks,
): NodejsFunction {
  const logGroup = new LogGroup(scope, `${id}Logs`, {
    logGroupName: name,
    retention: RetentionDays.TWO_WEEKS,
    removalPolicy: RemovalPolicy.DESTROY,
  });

  const role = new Role(scope, `${id}Role`, {
    roleName: name,
    assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
    description: `Runs the ${name} Lambda function`,
  });
  logGroup.grantWrite(role);

  return new NodejsFunction(scope, id, {
    functionName: name,
    entry: `${API_HANDLERS_DIR}/${entry}`,
    handler: "handler",
    runtime: Runtime.NODEJS_22_X,
    architecture: Architecture.ARM_64,
    memorySize,
    timeout: Duration.seconds(timeoutSeconds),
    role,
    logGroup,
    // NodejsFunction leaves @aws-sdk/* out of the bundle by default on Node 18+ runtimes (the
    // runtime has its own copy). Bundling it pins the version the tests ran with and keeps the
    // bundle self-contained (the synth test loads it).
    bundling: { minify: true, sourceMap: false, externalModules: [], ...(commandHooks === undefined ? {} : { commandHooks }) },
  });
}

/**
 * Ticket 3.4: the rights to free a build's slot (platform/api/build/slots.ts), for the deployer (the launcher has its own
 * wider statements; the builder task none): check the
 * build ended (ConditionCheckItem in `BUILD#*`, `status` only), delete its holder and count the counter down (in
 * `BUILD_SLOTS`, SLOT_RELEASE_ATTRIBUTES only). Transactions have no IAM action of their own: each item is authorized alone.
 */
export function slotReleaseStatements(tableArn: string): PolicyStatement[] {
  return [
    new PolicyStatement({
      effect: Effect.ALLOW,
      actions: ["dynamodb:ConditionCheckItem"],
      resources: [tableArn],
      conditions: {
        "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["BUILD#*"] },
        "ForAllValues:StringEquals": { "dynamodb:Attributes": [...SLOT_RELEASE_CHECK_ATTRIBUTES] },
      },
    }),
    new PolicyStatement({
      effect: Effect.ALLOW,
      actions: ["dynamodb:UpdateItem", "dynamodb:DeleteItem"],
      resources: [tableArn],
      conditions: {
        "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [BUILD_SLOTS_PARTITION], "dynamodb:Attributes": [...SLOT_RELEASE_ATTRIBUTES] },
        StringEqualsIfExists: { "dynamodb:ReturnValues": ["NONE"] },
      },
    }),
  ];
}
