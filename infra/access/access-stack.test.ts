// Static checks of the access stack (infra/access/access-stack.yaml). The stack is applied
// by Franck only, so these tests read the template; what only AWS can prove is listed in
// infra/access/README.md.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse, type Scalar, type ScalarTag, type CollectionTag, type YAMLSeq } from "yaml";
import {
  ACCOUNT,
  AI_WORKER_FUNCTION_NAME,
  APP_AI_FUNCTION_NAME,
  APP_AI_ROLE_ARN,
  APP_EMAIL_EVENTS_FUNCTION_NAME,
  APP_EMAIL_EVENTS_RULE_NAME,
  APP_MEDIA_BUCKET_NAME,
  APP_SECRETS_PARAMETER_PATH,
  APP_SERVER_APP_TAG,
  APP_SERVER_POLICY_ARN,
  APP_SERVER_ROLE_PREFIX,
  APPS_BUCKET_NAME,
  ASSETS_BUCKET_NAME,
  BUILD_CHECK_QUEUE_NAME,
  BUILD_CHECK_SCHEDULE_NAME,
  BUILD_CHECK_SCHEDULER_ROLE_NAME,
  BUILD_DLQ_NAME,
  BUILD_LAUNCHER_FUNCTION_NAME,
  BUILD_LAUNCHER_ROLE_ARN,
  BUILD_QUEUE_NAME,
  BUILDER_EXECUTION_ROLE_NAME,
  BUILDER_TASK_FAMILY,
  BUILDER_TASK_ROLE_NAME,
  BUILDS_CLUSTER_NAME,
  BUILDS_SUBNET_IDS,
  DEPLOY_DLQ_NAME,
  DEPLOY_QUEUE_NAME,
  DEPLOYER_FUNCTION_NAME,
  IAM_PATH,
  REGION,
  SECRETS_FUNCTION_NAME,
  SIGN_IN_CODE_FUNCTION_NAME,
  SITE_BUCKET_NAME,
  STACK_NAMES,
  TABLE_NAME,
} from "../lib/config.js";

// CloudFormation short-form intrinsics, turned into their long form ({ "Fn::Sub": ... }).
function scalarIntrinsic(tag: string, key: string, split = false): ScalarTag {
  return {
    tag,
    resolve: (value: string) => ({ [key]: split ? value.split(".") : value }),
  };
}
function seqIntrinsic(tag: string, key: string): CollectionTag {
  return {
    tag,
    collection: "seq",
    resolve: (seq) => ({ [key]: (seq as YAMLSeq).toJSON() }) as unknown as Scalar,
  };
}
const cfnTags = [
  scalarIntrinsic("!Ref", "Ref"),
  scalarIntrinsic("!Sub", "Fn::Sub"),
  scalarIntrinsic("!GetAtt", "Fn::GetAtt", true),
  seqIntrinsic("!Equals", "Fn::Equals"),
];

type Value = string | { Ref: string } | { "Fn::Sub": string };
type Cond = Record<string, Record<string, unknown>>;
interface Statement {
  Sid: string;
  Effect: "Allow" | "Deny";
  Action?: string | string[];
  NotAction?: string | string[];
  Resource?: Value | Value[];
  NotResource?: unknown;
  Condition?: Cond;
}
interface Resource {
  Type: string;
  Properties: Record<string, unknown>;
}
interface Template {
  Parameters: Record<string, { Type?: string; Default?: unknown; NoEcho?: boolean }>;
  Resources: Record<string, Resource>;
}

const templatePath = new URL("./access-stack.yaml", import.meta.url);
const templateText = readFileSync(templatePath, "utf8");
function loadTemplate(text = templateText): Template {
  return parse(text, { customTags: cfnTags }) as Template;
}
// A copy of the template with one exact piece of text replaced (the old, loose pattern).
function withText(oldText: string, newText: string): Template {
  expect(templateText.split(oldText), `"${oldText}" must occur exactly once`).toHaveLength(2);
  return loadTemplate(templateText.replace(oldText, newText));
}

const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const text = (v: Value): string =>
  typeof v === "string" ? v : "Ref" in v ? `Ref:${v.Ref}` : v["Fn::Sub"];

function statements(t: Template, logicalId: string): Statement[] {
  const props = t.Resources[logicalId]?.Properties as
    | { PolicyDocument: { Statement: Statement[] } }
    | undefined;
  if (!props) throw new Error(`${logicalId} missing from the template`);
  return props.PolicyDocument.Statement;
}
const DEPLOY_POLICIES = ["DeployPolicy", "DeployPolicyEdge", "DeployPolicyEc2", "DeployPolicyRead"];
// The Claude user's policies since ticket 2.12: the deploy reads (with the session denies) and the
// session policy, never the deploy writes.
const CLAUDE_POLICIES = ["DeployPolicyRead", "SessionPolicy"];
const ALL_POLICIES = ["BoundaryPolicy", ...DEPLOY_POLICIES, "SessionPolicy", "AppServerPolicy"];
const deployStatements = (t: Template) => DEPLOY_POLICIES.flatMap((id) => statements(t, id));
const claudeStatements = (t: Template) => CLAUDE_POLICIES.flatMap((id) => statements(t, id));
const boundaryStatements = (t: Template) => statements(t, "BoundaryPolicy");
// A copy of the template with every occurrence of a piece of text replaced.
function withAll(oldText: string, newText: string): Template {
  expect(templateText.includes(oldText), `"${oldText}" must occur`).toBe(true);
  return loadTemplate(templateText.split(oldText).join(newText));
}

// "Read" = the action name starts with Describe/List/Get/View/Validate, or apigateway:GET.
function isRead(action: string): boolean {
  if (action === "apigateway:GET") return true;
  const name = action.split(":")[1] ?? "";
  return /^(Describe|List|Get|View|Validate)/.test(name);
}

// IAM wildcard match (actions and ARNs), case-insensitive like IAM action names.
function matches(pattern: string, value: string): boolean {
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
  return re.test(value);
}

// A resource ARN is scoped when its resource name STARTS with "ssd-workshop-" (or the IAM path
// or SSM path "ssd-workshop/"), after the resource type ("role/", "log-group:", ...). Pseudo
// parameters such as ${AWS::AccountId} hold "::", so they are replaced before the ARN is split
// on ':'. S3 ARNs have no type: the bucket name itself must start with "ssd-workshop-". The only
// prefixes allowed between type and name are the log group paths Lambda and ECS use, and the
// schedule group of a schedule.
const NAMED_RESOURCE =
  /^(?:schedule\/\*\/|log-group:(?:\/aws\/lambda\/|\/ecs\/)|[a-z][a-z-]*[/:])?ssd-workshop[-/]/i;
function isScopedArn(arn: string): boolean {
  const parts = arn.replace(/\$\{AWS::[A-Za-z]+\}/g, "PSEUDO").split(":");
  if (parts[0] !== "arn" || parts.length < 6) return false;
  const resource = parts.slice(5).join(":");
  return parts[2] === "s3" ? resource.startsWith("ssd-workshop-") : NAMED_RESOURCE.test(resource);
}

// Writes that AWS cannot scope to a name or tag, keyed "Sid/action" so moving one to another
// statement needs a reviewer to look again. One line of reason each. A tag-adding action scoped
// only by aws:RequestTag can never be excused here (see unscopedWrites).
const ACTION_ALLOW_LIST: Record<string, string> = {
  "ActionsWithoutResourceScope/ecr:GetAuthorizationToken": "account-wide registry login token; repositories stay scoped by ecr:* on ssd-workshop-*",
  "ActionsWithoutResourceScope/ecs:DeregisterTaskDefinition": "IAM supports only Resource * for this action; it marks a revision INACTIVE, running tasks and services keep it (owner-accepted risk)",
  "ActionsWithoutResourceScope/logs:CreateLogDelivery": "vended log deliveries (API Gateway, Step Functions) support only Resource *",
  "ActionsWithoutResourceScope/logs:DeleteLogDelivery": "vended log deliveries support only Resource * (owner-accepted risk)",
  "TagEventSourceMappings/lambda:TagResource": "mapping ids are generated; a tag on a mapping grants nothing, since every mapping change needs lambda:FunctionArn ssd-workshop-* (WorkshopEventSourceMappings)",
  "WorkshopServiceLinkedRoles/iam:CreateServiceLinkedRole": "limited by iam:AWSServiceName to ECS's service-linked role, whose name and rights AWS defines",
  "CloudFrontUntaggableParts/cloudfront:CreateOriginAccessControl": "generated id, no tags; create only, so existing controls of other distributions cannot be changed or deleted",
  "CloudFrontUntaggableParts/cloudfront:CreateCachePolicy": "generated id, no tags; create only",
  "CloudFrontUntaggableParts/cloudfront:CreateOriginRequestPolicy": "generated id, no tags; create only",
  "CloudFrontUntaggableParts/cloudfront:CreateResponseHeadersPolicy": "generated id, no tags; create only",
  "Ec2RunInstancesAmazonImages/ec2:RunInstances": "AMIs are read-only inputs, limited by ec2:Owner to images Amazon owns",
};
const DEPLOY_EXCEPTIONS: Record<string, string> = {
  ...ACTION_ALLOW_LIST,
  "CertificatesThroughCloudFormation/acm:RequestCertificate": "authorizes no existing resource; only through CloudFormation, which tags it in the same create (TagOnCreateThroughCloudFormation); domains limited by acm:DomainNames (acmDomainGaps)",
};
// The only Allow actions of the Claude user that are not reads (ticket 2.12), keyed "Sid/action".
// Everything else the user may do must be a read (isRead), so sessions change nothing live.
const SESSION_EXCEPTIONS: Record<string, string> = {
  "Bedrock/bedrock:InvokeModel": "calls Anthropic models only; no resource is changed",
  "Bedrock/bedrock:InvokeModelWithResponseStream": "calls Anthropic models only; no resource is changed",
  "SesForTesting/ses:SendEmail": "identities ssd-workshop@rankly.games and rankly.games and the ssd-workshop-email configuration set only, sender pinned by ses:FromAddress (sesScopeGaps), recipients limited to SessionTestRecipients (try 3)",
  "WorkshopLogReads/logs:FilterLogEvents": "a read of workshop log groups only (its name has no read prefix)",
  "WorkshopLogReads/logs:StartQuery": "a Logs Insights query over workshop log groups only; it reads, and changes nothing",
  "WorkshopLogReads/logs:StartLiveTail": "a live tail of workshop log groups only; it reads, and changes nothing",
};
// The boundary's own exceptions (same rules as the deploy policies).
const BOUNDARY_ALLOW_LIST: Record<string, string> = {
  "Bedrock/bedrock:InvokeModel": "calls Anthropic models only; no resource is changed",
  "Bedrock/bedrock:InvokeModelWithResponseStream": "calls Anthropic models only; no resource is changed",
  "SendCodes/ses:SendEmail": "identities ssd-workshop@rankly.games and rankly.games and the ssd-workshop-email configuration set only, sender pinned by ses:FromAddress (sesScopeGaps)",
  "AccountWideServiceCalls/ecr:GetAuthorizationToken": "account-wide registry login token; image pulls stay scoped to ssd-workshop-* repositories",
  "AccountWideServiceCalls/ecs:ListTasks": "returns task ARNs only (no overrides); the launcher's own grant is limited to the builds cluster with ecs:cluster (ticket 3.14, Franck's yes 2026-11-26)",
  "Transcribe/transcribe:StartTranscriptionJob": "names no resource (Service Authorization Reference); this region only; the AI function's role limits its output to the media bucket's transcripts/ (ticket 3.21)",
  "Transcribe/transcribe:GetTranscriptionJob": "this region only; the AI function's role names its own jobs, ssd-workshop-app-ai-* (ticket 3.21)",
  "Transcribe/transcribe:DeleteTranscriptionJob": "this region only; the AI function's role names its own jobs, ssd-workshop-app-ai-* (ticket 3.21)",
  "WorkshopMetrics/cloudwatch:PutMetricData": "limited by cloudwatch:namespace to ssd-workshop",
  "AccountWideServiceCalls/ssmmessages:*": "Session Manager channels of the calling instance; no resource scope exists",
  "AccountWideServiceCalls/ec2messages:*": "Run Command channel of the calling instance; no resource scope exists",
};

// Creates allowed on Resource "*" with only aws:RequestTag. A request tag is true for every
// resource a call names, so this is safe only for actions that authorize no existing resource
// (AWS Service Authorization Reference). Keyed "Sid/action", one line of reason each.
const REQUEST_TAG_ON_ANY: Record<string, string> = {
  "CloudFrontTaggedCreate/cloudfront:CreateDistribution": "authorizes no existing resource; origins and policies are not authorized by it",
  "CertificatesTagged/acm:RequestCertificate": "authorizes no resource; domains limited by acm:DomainNames (acmDomainGaps)",
};

// Tag-adding actions. Wildcards count when they would match one of these names.
const TAG_ADDING = ["TagResource", "AddTagsToCertificate", "AddTagsToResource", "CreateTags", "TagRole", "TagUser", "TagPolicy"];
function addsTags(pattern: string): boolean {
  const service = pattern.split(":")[0] ?? "";
  return TAG_ADDING.some((name) => matches(pattern, `${service}:${name}`));
}

const condValues = (c: Cond | undefined, op: string, key: string) => list(c?.[op]?.[key] as unknown);
const projectTag = (c: Cond | undefined, key: string) => {
  const v = condValues(c, "StringEquals", key);
  return v.length === 1 && v[0] === "ssd-workshop";
};
const subText = (v: unknown) => (typeof v === "string" ? v : text(v as Value));

interface Scope {
  names: boolean;
  requestTag: boolean;
  resourceTag: boolean;
  createAction: boolean;
  dns: boolean;
  functionArn: boolean;
  tagOnCreate: boolean;
}

// EC2 create actions allowed only with the project tag in the request.
function taggedEc2Creates(t: Template): Set<string> {
  const creates = new Set<string>();
  for (const s of deployStatements(t)) {
    if (s.Effect !== "Allow" || !projectTag(s.Condition, "aws:RequestTag/project")) continue;
    for (const a of list(s.Action)) if (a.startsWith("ec2:") && !a.includes("*")) creates.add(a.slice(4));
  }
  return creates;
}

const DNS_NAMES = ["workshop.rankly.games", "*.workshop.rankly.games"];
const DNS_TYPES = ["A", "AAAA", "CNAME"];
// DNS scope: names under workshop.rankly.games, record types A/AAAA/CNAME, and a Null guard on
// both keys (ForAllValues is true when a key is missing).
function dnsScoped(c: Cond | undefined): boolean {
  const names = condValues(c, "ForAllValues:StringLike", "route53:ChangeResourceRecordSetsNormalizedRecordNames");
  const types = condValues(c, "ForAllValues:StringEquals", "route53:ChangeResourceRecordSetsRecordTypes");
  const guard = c?.Null ?? {};
  return (
    names.length > 0 && names.every((n) => DNS_NAMES.includes(String(n))) &&
    types.length > 0 && types.every((v) => DNS_TYPES.includes(String(v))) &&
    guard["route53:ChangeResourceRecordSetsNormalizedRecordNames"] === "false" &&
    guard["route53:ChangeResourceRecordSetsRecordTypes"] === "false"
  );
}

// Tagging a resource while CloudFormation creates it (CreateDistributionWithTags and
// RequestCertificate with tags also authorize TagResource / AddTagsToCertificate). Safe only with
// all three guards: the project tag in the request, no project tag on the resource yet, and the
// call made through CloudFormation (whose resource import is denied by NoResourceImport), so an
// existing resource of another project cannot be tagged and then taken over.
function tagOnCreateGuarded(c: Cond | undefined): boolean {
  return (
    projectTag(c, "aws:RequestTag/project") &&
    c?.Null?.["aws:ResourceTag/project"] === "true" &&
    condValues(c, "ForAnyValue:StringEquals", "aws:CalledVia").join() === "cloudformation.amazonaws.com"
  );
}
const TAG_ON_CREATE_ACTIONS = ["cloudfront:TagResource", "acm:AddTagsToCertificate"];

// CloudFormation's API Gateway v2 handler tags a new API or stage through the tags endpoint,
// whose resource has no resource-tag key (Service Authorization Reference), so the Null guard
// above cannot apply. Safe with the project tag in the request, the call made through
// CloudFormation (resource import denied) and nothing but the tags endpoint as resource.
const APIGW_TAGS_ARN = "arn:aws:apigateway:${AWS::Region}::/tags/*";
const APIGW_TAG_ACTIONS = ["apigateway:POST", "apigateway:PUT"];
function apigwTagOnCreate(s: Statement): boolean {
  const c = s.Condition;
  const resources = list(s.Resource).map(text);
  return (
    projectTag(c, "aws:RequestTag/project") &&
    condValues(c, "ForAnyValue:StringEquals", "aws:CalledVia").join() === "cloudformation.amazonaws.com" &&
    resources.length === 1 && resources[0] === APIGW_TAGS_ARN
  );
}

function scopeOf(s: Statement, t: Template): Scope {
  const c = s.Condition;
  const resources = list(s.Resource).map(text);
  const createValues = condValues(c, "StringEquals", "ec2:CreateAction");
  const creates = taggedEc2Creates(t);
  const fnArns = condValues(c, "ArnLike", "lambda:FunctionArn").map(subText);
  return {
    names: resources.length > 0 && resources.every(isScopedArn),
    requestTag: projectTag(c, "aws:RequestTag/project"),
    resourceTag: projectTag(c, "aws:ResourceTag/project"),
    // ec2:CreateAction counts only when every value is a create that itself needs the project tag.
    createAction: createValues.length > 0 && createValues.every((v) => creates.has(String(v))),
    dns: dnsScoped(c),
    functionArn: fnArns.length > 0 && fnArns.every(isScopedArn),
    tagOnCreate: tagOnCreateGuarded(c),
  };
}

// Every unscoped write in a set of statements, as "Sid/action" strings.
function unscopedWrites(t: Template, stmts: Statement[], allowList: Record<string, string>): string[] {
  const found: string[] = [];
  for (const s of stmts) {
    if (s.Effect !== "Allow") continue;
    if (s.NotAction !== undefined || s.NotResource !== undefined) {
      found.push(`${s.Sid}/NotAction-or-NotResource`);
      continue;
    }
    const sc = scopeOf(s, t);
    const requestTagOnly = sc.requestTag && !sc.resourceTag && !sc.names;
    const wildcardResource = list(s.Resource).map(text).some((r) => r.includes("*"));
    for (const a of list(s.Action).filter((x) => !isRead(x))) {
      const key = `${s.Sid}/${a}`;
      if (sc.tagOnCreate && TAG_ON_CREATE_ACTIONS.includes(a)) continue;
      if (APIGW_TAG_ACTIONS.includes(a) && apigwTagOnCreate(s)) continue;
      if (requestTagOnly) {
        // A tag in the request says nothing about the resources the call names: with only
        // aws:RequestTag, the role could tag ANY existing resource and then change it through
        // the ResourceTag statements. Same for API Gateway writes under existing APIs, and for
        // any create on Resource "*" (it also covers the existing parents it names).
        const anyResource = list(s.Resource).map(text).includes("*");
        if (addsTags(a) || (a.startsWith("apigateway:") && wildcardResource)) found.push(key);
        else if (anyResource && !(key in REQUEST_TAG_ON_ANY)) found.push(key);
        continue;
      }
      if (sc.names || sc.resourceTag || sc.createAction || sc.dns || sc.functionArn) continue;
      if (!(key in allowList)) found.push(key);
    }
  }
  return found;
}
const deployGaps = (t: Template) => unscopedWrites(t, deployStatements(t), DEPLOY_EXCEPTIONS);
const boundaryGaps = (t: Template) => unscopedWrites(t, boundaryStatements(t), BOUNDARY_ALLOW_LIST);

// Reads whose answer holds secrets or another project's full configuration (environment
// variables, user data, stack outputs, API keys, IAM documents, secret and parameter values,
// origin headers, contact addresses, VPN pre-shared keys). None may be allowed account-wide unless an explicit deny
// keeps it to the project tag.
const SECRET_READS = [
  "lambda:ListFunctions", "lambda:GetFunction", "lambda:GetFunctionConfiguration",
  "ecs:DescribeTaskDefinition", "apigateway:GET",
  "cloudformation:DescribeStacks", "cloudformation:GetTemplate", "cloudformation:ListExports",
  "ec2:DescribeInstanceAttribute", "ec2:DescribeLaunchTemplateVersions",
  "iam:GetAccountAuthorizationDetails", "iam:GetRole", "iam:GetRolePolicy", "iam:GetPolicyVersion",
  "secretsmanager:GetSecretValue", "ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath",
  "cloudfront:GetDistributionConfig", "ses:ListContacts", "ses:GetContact", "ses:GetAccount",
  "ec2:DescribeVpnConnections",
];
// Owner-accepted account-wide reads of that list, keyed "Sid/action" and named exactly (a wildcard
// that covers one is still a gap). Deploy policies only: the boundary gets none.
const ACCEPTED_SECRET_READS: Record<string, string> = {
  "ActionsWithoutResourceScope/ecs:DescribeTaskDefinition":
    "IAM supports only Resource * for it, and CloudFormation reads every task definition it manages with the caller's rights (accepted risk, Franck 2026-11-23)",
};
function secretReadGaps(t: Template, stmts: Statement[], accepted: Record<string, string> = {}): string[] {
  const covers = (s: Statement, a: string) => list(s.Action).some((p) => matches(p, a));
  return SECRET_READS.filter((a) => {
    const wide = stmts.some((s) => {
      if (s.Effect !== "Allow" || !covers(s, a)) return false;
      if (list(s.Action).includes(a) && `${s.Sid}/${a}` in accepted) return false;
      const sc = scopeOf(s, t);
      return !(sc.names || sc.resourceTag || sc.functionArn);
    });
    const deniedOutsideTag = stmts.some(
      (s) =>
        s.Effect === "Deny" && covers(s, a) && list(s.Resource).map(text).includes("*") &&
        (s.Condition === undefined ||
          (Object.keys(s.Condition).length === 1 &&
            condValues(s.Condition, "StringNotEquals", "aws:ResourceTag/project")[0] === "ssd-workshop")),
    );
    return wide && !deniedOutsideTag;
  });
}

// ec2:RunInstances: images only with ec2:Owner amazon; network interfaces only with the project
// resource tag (a request tag would also hold for another project's existing interface).
const SAMPLE_IMAGE = "arn:aws:ec2:eu-central-1::image/ami-0abc";
const SAMPLE_ENI = "arn:aws:ec2:eu-central-1:${AWS::AccountId}:network-interface/eni-0abc";
function runInstancesGaps(t: Template): string[] {
  const gaps: string[] = [];
  for (const s of deployStatements(t)) {
    if (s.Effect !== "Allow" || !list(s.Action).some((p) => matches(p, "ec2:RunInstances"))) continue;
    const res = list(s.Resource).map(text);
    const owner = condValues(s.Condition, "StringEquals", "ec2:Owner");
    if (res.some((r) => matches(r, SAMPLE_IMAGE)) && !(owner.length === 1 && owner[0] === "amazon")) gaps.push(`${s.Sid}/image`);
    const sc = scopeOf(s, t);
    if (res.some((r) => matches(r, SAMPLE_ENI)) && !sc.resourceTag) gaps.push(`${s.Sid}/network-interface`);
  }
  return gaps;
}

// The access stack's own identities: no deploy right may change them.
const PROTECTED_IDENTITIES = [
  "role/ssd-workshop-deploy",
  "user/ssd-workshop-claude",
  "policy/ssd-workshop-boundary",
  "policy/ssd-workshop-deploy",
  "policy/ssd-workshop-deploy-edge",
  "policy/ssd-workshop-deploy-ec2",
  "policy/ssd-workshop-deploy-read",
  "policy/ssd-workshop-session",
].map((p) => `arn:aws:iam::\${AWS::AccountId}:${p}`);
const IAM_WRITES = [
  "iam:UpdateAssumeRolePolicy", "iam:PassRole", "iam:AttachRolePolicy", "iam:DetachRolePolicy",
  "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:DeleteRole", "iam:UpdateRole", "iam:TagRole",
  "iam:PutRolePermissionsBoundary", "iam:DeleteRolePermissionsBoundary", "iam:AttachUserPolicy",
  "iam:PutUserPolicy", "iam:CreateAccessKey", "iam:UpdateAccessKey", "iam:CreateLoginProfile",
  "iam:AddUserToGroup", "iam:CreatePolicyVersion", "iam:SetDefaultPolicyVersion",
  "iam:DeletePolicy", "iam:DeletePolicyVersion", "iam:TagPolicy",
];
/** The Allow statements whose actions cover `action`, on any resource (ticket 3.32: "never allowed" checks). */
const allowsAction = (stmts: Statement[], action: string) => stmts.filter((s) => s.Effect === "Allow" && list(s.Action).some((p) => matches(p, action))).map((s) => s.Sid);
const unconditionalDenies = (stmts: Statement[]) => stmts.filter((s) => s.Effect === "Deny" && s.Condition === undefined);
function denied(stmts: Statement[], arn: string, action: string): boolean {
  return unconditionalDenies(stmts).some((s) => {
    const res = list(s.Resource).map(text);
    if (!res.includes(arn) && !res.includes("*")) return false;
    return s.Action !== undefined
      ? list(s.Action).some((p) => matches(p, action))
      : !list(s.NotAction).some((p) => matches(p, action));
  });
}
function identityGaps(stmts: Statement[]): string[] {
  return PROTECTED_IDENTITIES.flatMap((arn) => IAM_WRITES.filter((a) => !denied(stmts, arn, a)).map((a) => `${arn}/${a}`));
}

// IAM writes that an Allow statement grants on the deploy role (path "/"), structurally.
const DEPLOY_ROLE_ARN = "arn:aws:iam::${AWS::AccountId}:role/ssd-workshop-deploy";
function deployRoleWrites(stmts: Statement[]): string[] {
  return stmts
    .filter((s) => s.Effect === "Allow" && list(s.Resource).map(text).some((r) => matches(r, DEPLOY_ROLE_ARN)))
    .flatMap((s) => list(s.Action).filter((a) => a.startsWith("iam:") && !isRead(a)).map((a) => `${s.Sid}/${a}`));
}

// Services a workshop role may be handed to (see docs/decisions.md).
const PASSED_TO = ["lambda.amazonaws.com", "ecs-tasks.amazonaws.com", "ec2.amazonaws.com", "states.amazonaws.com", "scheduler.amazonaws.com", "events.amazonaws.com"];
function passRoleGaps(stmts: Statement[], services = PASSED_TO): string[] {
  return stmts
    .filter((s) => s.Effect === "Allow" && list(s.Action).some((p) => matches(p, "iam:PassRole")))
    .filter((s) => {
      const passed = condValues(s.Condition, "StringEquals", "iam:PassedToService");
      const paths = list(s.Resource).map(text).every((r) => r.endsWith(":role/ssd-workshop/*"));
      return !paths || passed.length === 0 || !passed.every((v) => services.includes(String(v)));
    })
    .map((s) => s.Sid);
}

// S3 bucket names are global: every grant on ssd-workshop-* buckets must also require this account.
function s3AccountGaps(stmts: Statement[]): string[] {
  return stmts
    .filter((s) => s.Effect === "Allow" && list(s.Resource).map(text).some((r) => r.startsWith("arn:aws:s3:::")))
    .filter((s) => JSON.stringify(s.Condition?.StringEquals?.["aws:ResourceAccount"]) !== JSON.stringify({ Ref: "AWS::AccountId" }))
    .map((s) => s.Sid);
}

// Resource policies and exports that would share workshop data outside the account.
const SHARING = [
  "s3:PutBucketAcl", "s3:PutObjectAcl", "s3:PutObjectVersionAcl", "secretsmanager:PutResourcePolicy",
  "ecr:SetRepositoryPolicy", "lambda:CreateFunctionUrlConfig", "lambda:UpdateFunctionUrlConfig",
  "lambda:AddLayerVersionPermission", "sqs:AddPermission", "sns:AddPermission",
  "dynamodb:PutResourcePolicy", "dynamodb:ExportTableToPointInTime", "ssm:PutResourcePolicy",
  "logs:PutResourcePolicy", "logs:PutSubscriptionFilter", "logs:CreateExportTask",
  "s3:PutBucketLogging", "s3:PutInventoryConfiguration", "s3:PutAnalyticsConfiguration",
  "s3:PutReplicationConfiguration", "s3:PutBucketNotification",
];
// CDK's bucket notifications handler (a workshop role) calls PutBucketNotificationConfiguration,
// so the boundary cannot deny it (accepted risk in the README).
const BOUNDARY_SHARING = SHARING.filter((a) => a !== "s3:PutBucketNotification");
// Ticket 3.32 (room in the boundary): sharing actions the boundary allows on no resource at all, so no workload role can
// call them and their explicit deny left the boundary. A new Allow that covers one must bring its deny back.
const BOUNDARY_SHARING_NEVER_ALLOWED = ["secretsmanager:PutResourcePolicy", "ecr:SetRepositoryPolicy", "lambda:AddLayerVersionPermission", "sns:AddPermission", "ssm:PutResourcePolicy"];
const conditionalDeny = (stmts: Statement[], action: string, op: string, key: string) =>
  stmts.find((s) => s.Effect === "Deny" && list(s.Action).includes(action) && condValues(s.Condition, op, key).length > 0);

// Policy size as IAM counts it: minified JSON with the Sub values filled in.
const SAMPLE: Record<string, string> = {
  "AWS::AccountId": "123456789012",
  "AWS::Region": "eu-central-1",
  HostedZoneId: "Z".repeat(32),
  GitHubRepo: "kifbv@7999713/ssd-workshop@1467373954",
  // Room for four test addresses of 40 characters with their quotes and commas (Franck enters them at apply time).
  SessionTestRecipients: "x".repeat(4 * 43),
};
function resolve(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(resolve);
  if (v === null || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  if (typeof o.Ref === "string") {
    // Ticket 3.32 try 2: a managed policy's Ref is its ARN (try 1 counted AppServerPolicy's as nothing, 76 characters short).
    if (o.Ref === "BoundaryPolicy") return `arn:aws:iam::${SAMPLE["AWS::AccountId"]}:policy/ssd-workshop-boundary`;
    if (o.Ref === "AppServerPolicy") return `arn:aws:iam::${SAMPLE["AWS::AccountId"]}:policy/ssd-workshop-app-server`;
    const value = SAMPLE[o.Ref];
    if (value === undefined) throw new Error(`policy size: no sample value for Ref ${o.Ref}`);
    return value;
  }
  // `${!x}` is Sub's escape for the literal `${x}` (an IAM policy variable): count it as IAM gets it (try 2).
  if (typeof o["Fn::Sub"] === "string") return o["Fn::Sub"].replace(/\$\{([^}]+)\}/g, (_, k: string) => (k.startsWith("!") ? `\${${k.slice(1)}}` : (SAMPLE[k] ?? k)));
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, resolve(x)]));
}
// The resource part of an IAM ARN IAM accepts in a policy's Resource: "*", root, or one of its resource types.
const IAM_RESOURCE_PREFIXES = ["user/", "federated-user/", "role/", "group/", "policy/", "instance-profile/", "mfa/", "sms-mfa/", "server-certificate/", "saml-provider/", "oidc-provider/", "access-report/"];
function invalidIamResources(t: Template): string[] {
  return ALL_POLICIES.flatMap((id) =>
    statements(t, id).flatMap((s) =>
      [...list(s.Resource), ...list(s.NotResource as Value | Value[] | undefined)]
        .map((r) => live(r))
        .filter((arn) => {
          const m = /^arn:aws:iam::[^:]*:(.*)$/.exec(arn);
          if (!m) return false;
          const part = m[1] ?? "";
          return !(part === "*" || part === "root" || IAM_RESOURCE_PREFIXES.some((p) => part.startsWith(p)));
        })
        .map((arn) => `${id}/${s.Sid}: ${arn}`),
    ),
  );
}
const policySize = (t: Template, id: string) =>
  JSON.stringify(resolve((t.Resources[id]?.Properties as { PolicyDocument: unknown }).PolicyDocument)).length;

// EC2 resource types each create action authorizes besides the one it creates, from the AWS
// Service Authorization Reference (servicereference.us-east-1.amazonaws.com/v1/ec2/ec2.json,
// read 2026-11-22). These are existing parents: a request tag in the call is true for them too.
const EC2_PARENTS: Record<string, string[]> = {
  CreateVpc: ["ipam-pool", "ipv6pool-ec2"],
  CreateInternetGateway: [],
  AllocateAddress: ["ipam-pool", "ipv4pool-ec2"],
  CreateLaunchTemplate: [],
  CreateVolume: ["snapshot"],
  CreateNetworkInterface: ["security-group", "subnet"],
  CreateSubnet: ["ipam-pool", "vpc"],
  CreateSecurityGroup: ["vpc"],
  CreateRouteTable: ["vpc"],
  CreateNatGateway: ["elastic-ip", "subnet", "vpc"],
  CreateVpcEndpoint: ["route-table", "security-group", "subnet", "vpc"],
  RunInstances: [
    "capacity-reservation", "image", "key-pair", "launch-template", "network-interface",
    "placement-group", "security-group", "snapshot", "subnet",
  ],
};
const sampleEc2Arn = (type: string) =>
  ["image", "snapshot"].includes(type)
    ? `arn:aws:ec2:eu-central-1::${type}/x-0abc`
    : `arn:aws:ec2:eu-central-1:\${AWS::AccountId}:${type}/x-0abc`;
// Every EC2 action in a request-tag-only statement must list no ARN that matches one of its
// parents; an EC2 action missing from EC2_PARENTS fails, so the table is kept up to date.
function ec2ParentGaps(t: Template): string[] {
  const gaps: string[] = [];
  for (const s of deployStatements(t)) {
    const sc = scopeOf(s, t);
    if (s.Effect !== "Allow" || !sc.requestTag || sc.resourceTag) continue;
    const res = list(s.Resource).map(text);
    for (const a of list(s.Action).filter((x) => x.startsWith("ec2:"))) {
      const names = Object.keys(EC2_PARENTS).filter((n) => matches(a, `ec2:${n}`));
      if (names.length === 0) gaps.push(`${s.Sid}/${a}/not-in-EC2_PARENTS`);
      for (const n of names) {
        for (const p of EC2_PARENTS[n] ?? []) if (res.some((r) => matches(r, sampleEc2Arn(p)))) gaps.push(`${s.Sid}/${n}/${p}`);
      }
    }
  }
  return gaps;
}

// A deny on Resource "*" of an action, with a condition, found by operator and key.
const denyWith = (stmts: Statement[], action: string, op: string, key: string) =>
  stmts.filter(
    (s) => s.Effect === "Deny" && list(s.Action).some((p) => matches(p, action)) &&
      list(s.Resource).map(text).includes("*") && condValues(s.Condition, op, key).length > 0,
  );

// ECS: a workshop task definition may run only on ssd-workshop-* clusters (ecs:cluster), for
// every principal that has ecs:* on task definitions. Services are scoped by their ARN, which
// holds the cluster name (service/ssd-workshop-*/*). StartTask is denied outright (ecsPlacement).
function ecsClusterGaps(stmts: Statement[]): string[] {
  return ["ecs:RunTask"].filter(
    (a) => !denyWith(stmts, a, "ArnNotLike", "ecs:cluster").some((s) =>
      condValues(s.Condition, "ArnNotLike", "ecs:cluster").map(subText).every(isScopedArn)),
  );
}

// EventBridge: a rule may only match events whose source is ssd-workshop.*, and must name a
// source (a pattern without one, or a schedule, could match other projects' events).
function eventRuleGaps(stmts: Statement[]): string[] {
  const gaps: string[] = [];
  const sources = denyWith(stmts, "events:PutRule", "ForAnyValue:StringNotLike", "events:source");
  if (!sources.some((s) => condValues(s.Condition, "ForAnyValue:StringNotLike", "events:source").every((v) => /^ssd-workshop\.[^*]*\*?$/.test(String(v)))))
    gaps.push("events:source");
  const missing = denyWith(stmts, "events:PutRule", "Null", "events:source");
  if (!missing.some((s) => s.Condition?.Null?.["events:source"] === "true" && Object.keys(s.Condition).length === 1)) gaps.push("events:source-missing");
  return gaps;
}

// ACM: every grant of RequestCertificate needs workshop domain names and a Null guard.
function acmDomainGaps(stmts: Statement[]): string[] {
  return stmts
    .filter((s) => s.Effect === "Allow" && list(s.Action).some((p) => matches(p, "acm:RequestCertificate")))
    .filter((s) => {
      const names = condValues(s.Condition, "ForAllValues:StringLike", "acm:DomainNames");
      const ok = names.length > 0 && names.every((n) => DNS_NAMES.includes(String(n)));
      return !ok || s.Condition?.Null?.["acm:DomainNames"] !== "false";
    })
    .map((s) => s.Sid);
}

// SES: sends only through the workshop sender's identities and the ssd-workshop-email configuration set, with ses:FromAddress pinned.
const SES_IDENTITIES = [
  "arn:aws:ses:*:${AWS::AccountId}:identity/ssd-workshop@rankly.games",
  "arn:aws:ses:*:${AWS::AccountId}:identity/rankly.games",
  "arn:aws:ses:${AWS::Region}:${AWS::AccountId}:configuration-set/ssd-workshop-email",
];
function sesScopeGaps(stmts: Statement[]): string[] {
  return stmts
    .filter((s) => s.Effect === "Allow" && list(s.Action).some((p) => p.startsWith("ses:Send")))
    .filter((s) => {
      const res = list(s.Resource).map(text);
      const from = condValues(s.Condition, "StringEquals", "ses:FromAddress");
      return !(res.length > 0 && res.every((r) => SES_IDENTITIES.includes(r)) && from.length === 1 && from[0] === "ssd-workshop@rankly.games");
    })
    .map((s) => s.Sid);
}

// GitHub OIDC: the role trusts refs/heads/main, which also matches pull_request_target,
// workflow_run, issue_comment and schedule jobs on main. Only deploy.yml may ask for an OIDC
// token, and it may run only on push to main.
function oidcWorkflowGaps(files: Record<string, string>): string[] {
  const gaps: string[] = [];
  for (const [name, body] of Object.entries(files)) {
    const asksToken = /id-token:\s*write|write-all/.test(body);
    if (name !== "deploy.yml") {
      if (asksToken) gaps.push(`${name}/id-token`);
      continue;
    }
    const on = (parse(body) as { on?: unknown }).on;
    const triggers = typeof on === "object" && on !== null ? Object.keys(on) : list(on as string | string[] | undefined);
    const branches = list((on as { push?: { branches?: string[] } } | undefined)?.push?.branches);
    if (triggers.join() !== "push" || branches.join() !== "main") gaps.push(`${name}/triggers`);
  }
  return gaps;
}
const workflowsDir = new URL("../../.github/workflows/", import.meta.url);
const workflowFiles = (): Record<string, string> =>
  Object.fromEntries(
    readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, readFileSync(new URL(f, workflowsDir), "utf8")]),
  );

// A small IAM evaluator for the ECS placement checks (ticket 2.2): an action on one resource with
// the given condition keys is allowed when an Allow statement matches and no Deny statement does.
// Sub values are filled in with the workshop's real account and region. Operators it does not
// know make it throw, so a new condition is never silently read as true or false.
type Ctx = Record<string, string | string[]>;
const LIVE: Record<string, string> = { "AWS::AccountId": ACCOUNT, "AWS::Region": REGION };
// A Ref to a CommaDelimitedList parameter (SessionTestRecipients) stands for its default values.
const TEMPLATE_PARAMETERS = loadTemplate().Parameters;
const expandList = (v: unknown): unknown[] => {
  const ref = typeof v === "object" && v !== null && "Ref" in v ? String((v as { Ref: unknown }).Ref) : undefined;
  const p = ref === undefined ? undefined : TEMPLATE_PARAMETERS[ref];
  return p?.Type === "CommaDelimitedList" ? String(p.Default).split(",").map((x) => x.trim()) : [v];
};
const live = (v: unknown): string =>
  typeof v === "string" ? v : text(v as Value).replace(/\$\{([^}]+)\}/g, (_, k: string) => (k.startsWith("!") ? `\${${k.slice(1)}}` : (LIVE[k] ?? k)));
/** A resource with IAM policy variables (`${aws:PrincipalTag/x}`, ticket 3.32) filled from the request; undefined when one is missing. */
function withVariables(resource: string, ctx: Ctx): string | undefined {
  let missing = false;
  const filled = resource.replace(/\$\{([^}]+)\}/g, (_, k: string) => {
    const v = ctx[k];
    if (typeof v !== "string") missing = true;
    return typeof v === "string" ? v : "";
  });
  return missing ? undefined : filled;
}
function conditionHolds(c: Cond | undefined, ctx: Ctx): boolean {
  return Object.entries(c ?? {}).every(([op, keys]) =>
    Object.entries(keys).every(([key, raw]) => {
      // Policy variables in condition values (3.32 try 2's aws:PrincipalArn on the tag) are filled from the request;
      // a missing one makes the key's check fail, as IAM does.
      const filledWant = list(raw as unknown).flatMap(expandList).map(live).map((w) => withVariables(w, ctx));
      if (filledWant.some((w) => w === undefined)) return false;
      const want = filledWant as string[];
      const got = key in ctx ? list(ctx[key]) : undefined;
      // ...IfExists (ticket 3.32): a missing key passes; a present one is checked as without the suffix.
      if (op.endsWith("IfExists") && got === undefined) return true;
      const base = op.replace(/^ForAnyValue:|^ForAllValues:/, "").replace(/IfExists$/, "");
      const one = (v: string): boolean => {
        switch (base) {
          case "StringEquals": case "ArnEquals": return want.includes(v);
          case "StringLike": case "ArnLike": return want.some((w) => matches(w, v));
          case "StringNotEquals": case "ArnNotEquals": return !want.includes(v);
          case "StringNotLike": case "ArnNotLike": return !want.some((w) => matches(w, v));
          default: throw new Error(`operator ${op} not known to the test evaluator`);
        }
      };
      if (op === "Null") return want[0] === "true" ? got === undefined : got !== undefined;
      if (op.startsWith("ForAnyValue:")) return got !== undefined && got.some(one);
      if (op.startsWith("ForAllValues:")) return got === undefined || got.every(one);
      // Single-valued: a missing key fails a positive operator and passes a negated one.
      if (got === undefined) return /Not/.test(base);
      return got.length === 1 && one(got[0] as string);
    }),
  );
}
function statementApplies(s: Statement, action: string, resource: string, ctx: Ctx): boolean {
  const acts = s.Action !== undefined ? list(s.Action).some((p) => matches(p, action)) : !list(s.NotAction).some((p) => matches(p, action));
  return acts && list(s.Resource).map(live).some((r) => { const filled = withVariables(r, ctx); return filled !== undefined && matches(filled, resource); }) && conditionHolds(s.Condition, ctx);
}
function allowedBy(stmts: Statement[], action: string, resource: string, ctx: Ctx = {}): boolean {
  const hits = stmts.filter((s) => statementApplies(s, action, resource, ctx));
  return hits.some((s) => s.Effect === "Allow") && !hits.some((s) => s.Effect === "Deny");
}
const ECS_ARN = `arn:aws:ecs:${REGION}:${ACCOUNT}`;
const WORKSHOP_CLUSTER = `${ECS_ARN}:cluster/ssd-workshop-builds`;
const OTHER_CLUSTER = `${ECS_ARN}:cluster/letters`;
const BUILDER_TASK_DEFINITION = `${ECS_ARN}:task-definition/ssd-workshop-builder:3`;
const WORKSHOP_SERVICE = `${ECS_ARN}:service/ssd-workshop-builds/ssd-workshop-app`;
const OTHER_SUBNET = "subnet-0aaaaaaaaaaaaaaaa";
const WORKLOAD_ROLE = `arn:aws:iam::${ACCOUNT}:role/ssd-workshop/ssd-workshop-builder-task`;
const SERVICE_DENY_SUBNET_LIST = "[subnet-05229d71b1e0b41ff, subnet-0965bcee41d455dba]";
// Every ECS action that carries ecs:subnet, per servicereference ecs.json
// (servicereference.us-east-1.amazonaws.com/v1/ecs/ecs.json), read 2026-11-24. RunTask and
// StartTask carry none. A new action with the key must be added here and to both denies.
const ECS_SUBNET_ACTIONS = [
  "ecs:CreateService", "ecs:UpdateService",
  "ecs:CreateExpressGatewayService", "ecs:UpdateExpressGatewayService",
];

const template = loadTemplate();

describe("access stack: deploy policies (criterion 2)", () => {
  it("limits every write to ssd-workshop-* names, the project tag, workshop DNS, or a listed exception", () => {
    expect(deployGaps(template)).toEqual([]);
  });

  it("keeps every allow-list entry in use, so the lists cannot hide stale exceptions", () => {
    const used = (stmts: Statement[]) => stmts.flatMap((s) => list(s.Action).map((a) => `${s.Sid}/${a}`));
    expect(Object.keys(DEPLOY_EXCEPTIONS).filter((k) => !used(deployStatements(template)).includes(k))).toEqual([]);
    expect(Object.keys(BOUNDARY_ALLOW_LIST).filter((k) => !used(boundaryStatements(template)).includes(k))).toEqual([]);
    expect(Object.keys(REQUEST_TAG_ON_ANY).filter((k) => !used(deployStatements(template)).includes(k))).toEqual([]);
    expect(Object.keys(ACCEPTED_SECRET_READS).filter((k) => !used(deployStatements(template)).includes(k))).toEqual([]);
    expect(Object.keys(SESSION_EXCEPTIONS).filter((k) => !used(claudeStatements(template)).includes(k))).toEqual([]);
  });

  it("fails when a write is loosened to Resource *", () => {
    const loose = withText(
      "Action: [dynamodb:*, lambda:*",
      'Action: [dynamodb:*]\n            Resource: "*"\n          - Sid: Rest\n            Effect: Allow\n            Action: [lambda:*',
    );
    expect(deployGaps(loose)).toContain("NamedWorkshopResources/dynamodb:*");
  });

  it("fails on a tag-adding action scoped only by aws:RequestTag (tag takeover)", () => {
    const cloudfront = withText("Action: cloudfront:CreateDistribution\n", "Action: [cloudfront:CreateDistribution, cloudfront:TagResource]\n");
    expect(deployGaps(cloudfront)).toContain("CloudFrontTaggedCreate/cloudfront:TagResource");
    const acm = withText("Action: acm:RequestCertificate\n", "Action: [acm:RequestCertificate, acm:AddTagsToCertificate]\n");
    expect(deployGaps(acm)).toContain("CertificatesTagged/acm:AddTagsToCertificate");
    // A wildcard counts when it could match a tag-adding name (here cloudfront:CreateTags).
    const wildcard = withText("Action: cloudfront:CreateDistribution\n", "Action: cloudfront:Create*\n");
    expect(deployGaps(wildcard)).toContain("CloudFrontTaggedCreate/cloudfront:Create*");
    const ec2 = withText("Action: [ec2:CreateVpc,", "Action: [ec2:CreateTags, ec2:CreateVpc,");
    expect(deployGaps(ec2)).toContain("Ec2NewTopLevel/ec2:CreateTags");
  });

  it("tags new distributions and certificates only while CloudFormation creates them (tag on create)", () => {
    // CreateDistributionWithTags and RequestCertificate with tags also authorize the tagging action.
    expect(deployGaps(template)).toEqual([]);
    const sid = "TagOnCreateThroughCloudFormation";
    // Each guard is needed: without it, an existing untagged resource of another project could
    // be tagged and then changed through the ResourceTag statements.
    const noCalledVia = withText(
      '              "Null": {aws:ResourceTag/project: "true"}\n              ForAnyValue:StringEquals: {aws:CalledVia: cloudformation.amazonaws.com}\n',
      '              "Null": {aws:ResourceTag/project: "true"}\n',
    );
    expect(deployGaps(noCalledVia)).toContain(`${sid}/cloudfront:TagResource`);
    const noNull = withText('              "Null": {aws:ResourceTag/project: "true"}\n              ForAnyValue', "              ForAnyValue");
    expect(deployGaps(noNull)).toContain(`${sid}/acm:AddTagsToCertificate`);
    const otherAction = withText("Action: [cloudfront:TagResource, acm:AddTagsToCertificate]", "Action: [cloudfront:TagResource, acm:AddTagsToCertificate, ec2:CreateTags]");
    expect(deployGaps(otherAction)).toContain(`${sid}/ec2:CreateTags`);
  });

  it("tags new APIs and stages through the API Gateway tags endpoint only via CloudFormation (live: first API deploy)", () => {
    expect(deployGaps(template)).toEqual([]);
    const sid = "ApiGatewayTagOnCreateThroughCloudFormation";
    const statement = deployStatements(template).find((st) => st.Sid === sid);
    expect(list(statement?.Action)).toEqual(APIGW_TAG_ACTIONS);
    // Without the call path, the role could tag another project's API and then change it
    // through ApiGatewayTaggedChange.
    const noCalledVia = withText(
      "              StringEquals: {aws:RequestTag/project: ssd-workshop}\n              ForAnyValue:StringEquals: {aws:CalledVia: cloudformation.amazonaws.com}\n          # Creating a tagged stage",
      "              StringEquals: {aws:RequestTag/project: ssd-workshop}\n          # Creating a tagged stage",
    );
    expect(deployGaps(noCalledVia)).toContain(`${sid}/apigateway:POST`);
    // Any resource other than the tags endpoint (here every API) is refused.
    const wider = withText("Resource: !Sub arn:aws:apigateway:${AWS::Region}::/tags/*", "Resource: !Sub arn:aws:apigateway:${AWS::Region}::/*");
    expect(deployGaps(wider)).toContain(`${sid}/apigateway:PUT`);
  });

  it("tags a new stage only on a project API and only via CloudFormation (live: second API deploy)", () => {
    const sid = "ApiGatewayTagStagesOnCreate";
    const statement = deployStatements(template).find((st) => st.Sid === sid);
    expect(list(statement?.Action)).toEqual(["apigateway:TagResource"]);
    expect(list(statement?.Resource).map(text)).toEqual(["arn:aws:apigateway:${AWS::Region}::/apis/*"]);
    expect(projectTag(statement?.Condition, "aws:RequestTag/project")).toBe(true);
    expect(projectTag(statement?.Condition, "aws:ResourceTag/project")).toBe(true);
    expect(condValues(statement?.Condition, "ForAnyValue:StringEquals", "aws:CalledVia")).toEqual(["cloudformation.amazonaws.com"]);
    // Without the API's own tag, the role could tag (and then take over) any API.
    const noResourceTag = withText(
      "StringEquals: {aws:RequestTag/project: ssd-workshop, aws:ResourceTag/project: ssd-workshop}",
      "StringEquals: {aws:RequestTag/project: ssd-workshop}",
    );
    expect(deployGaps(noResourceTag)).toContain(`${sid}/apigateway:TagResource`);
  });

  it("denies CloudFormation resource import, so CloudFormation cannot adopt and tag another project's resource", () => {
    const deny = deployStatements(template).find((s) => s.Sid === "NoResourceImport");
    expect(deny?.Effect).toBe("Deny");
    expect(list(deny?.Action)).toContain("cloudformation:CreateChangeSet");
    expect(text(deny?.Resource as Value)).toBe("*");
    expect(deny?.Condition?.Null?.["cloudformation:ImportResourceTypes"]).toBe("false");
  });

  it("fails on API Gateway writes that reach every API in the region", () => {
    const region = withText(
      "            Action: [apigateway:POST, apigateway:PUT, apigateway:PATCH, apigateway:DELETE]\n            Resource:\n              - !Sub arn:aws:apigateway:${AWS::Region}::/restapis/*\n              - !Sub arn:aws:apigateway:${AWS::Region}::/apis/*\n            Condition:\n              StringEquals: {aws:ResourceTag/project: ssd-workshop}\n",
      "            Action: [apigateway:POST, apigateway:PUT, apigateway:PATCH, apigateway:DELETE]\n            Resource: !Sub arn:aws:apigateway:${AWS::Region}::/*\n",
    );
    expect(deployGaps(region)).toContain("ApiGatewayTaggedChange/apigateway:PATCH");
    // A request tag on a write under /restapis/* would let the role add stages to any API.
    const children = withText(
      "              - !Sub arn:aws:apigateway:${AWS::Region}::/restapis\n",
      "              - !Sub arn:aws:apigateway:${AWS::Region}::/restapis/*\n",
    );
    expect(deployGaps(children)).toContain("ApiGatewayTaggedCreate/apigateway:POST");
  });

  it("fails on event source mapping writes that are not tied to ssd-workshop-* functions", () => {
    const loose = withText(
      '            Condition:\n              ArnLike: {lambda:FunctionArn: !Sub "arn:aws:lambda:*:${AWS::AccountId}:function:ssd-workshop-*"}\n',
      "",
    );
    expect(deployGaps(loose)).toContain("WorkshopEventSourceMappings/lambda:DeleteEventSourceMapping");
    const otherFunctions = withText("function:ssd-workshop-*\"}", "function:*\"}");
    expect(deployGaps(otherFunctions)).toContain("WorkshopEventSourceMappings/lambda:CreateEventSourceMapping");
  });

  it("counts ec2:CreateAction as scope only for creates that need the project tag", () => {
    const loose = withText("{ec2:CreateAction: [RunInstances,", "{ec2:CreateAction: [CreateKeyPair, RunInstances,");
    expect(deployGaps(loose)).toContain("Ec2TagOnCreate/ec2:CreateTags");
  });

  it("fails on a change set resource of any stack", () => {
    const loose = withText(
      "            Resource: !Sub arn:aws:cloudformation:*:${AWS::AccountId}:stack/ssd-workshop-*/*\n",
      "            Resource:\n              - !Sub arn:aws:cloudformation:*:${AWS::AccountId}:stack/ssd-workshop-*/*\n              - !Sub arn:aws:cloudformation:*:${AWS::AccountId}:changeSet/*\n",
    );
    expect(deployGaps(loose)).toContain("WorkshopStacks/cloudformation:*");
  });

  it("limits service-linked roles to the services the workshop uses", () => {
    const slr = deployStatements(template).find((s) => s.Sid === "WorkshopServiceLinkedRoles");
    expect(slr?.Condition).toEqual({ StringEquals: { "iam:AWSServiceName": "ecs.amazonaws.com" } });
  });

  it("accepts only ARNs whose resource name starts with ssd-workshop- (with the dash)", () => {
    const account = "${AWS::AccountId}";
    for (const arn of [
      `arn:aws:iam::${account}:role/ssd-workshop/*`,
      "arn:aws:s3:::ssd-workshop-*",
      `arn:aws:logs:*:${account}:log-group:ssd-workshop-*`,
      `arn:aws:logs:*:${account}:log-group:/aws/lambda/ssd-workshop-*`,
      `arn:aws:logs:*:${account}:log-group:/ecs/ssd-workshop-*`,
      `arn:aws:scheduler:*:${account}:schedule/*/ssd-workshop-*`,
      `arn:aws:ecs:*:${account}:task-definition/ssd-workshop-*:*`,
      `arn:aws:cloudformation:*:${account}:stack/ssd-workshop-*/*`,
      `arn:aws:ssm:*:${account}:parameter/ssd-workshop/*`,
    ]) expect(isScopedArn(arn), arn).toBe(true);
    for (const arn of [
      `arn:aws:iam::${account}:role/*ssd-workshop*`,
      "arn:aws:s3:::bucket*ssd-workshop*",
      "arn:aws:s3:::other-bucket/ssd-workshop-*",
      "arn:aws:s3:::ssd-workshop*",
      `arn:aws:ecr:*:${account}:repository/ssd-workshop*`,
      `arn:aws:ecs:*:${account}:cluster/ssd-workshop*`,
      `arn:aws:logs:*:${account}:log-group:*ssd-workshop*`,
      `arn:aws:logs:*:${account}:log-group:/other/ssd-workshop-*`,
      `arn:aws:iam::${account}:role/*/ssd-workshop-*`,
      `arn:aws:cloudformation:*:${account}:changeSet/*`,
      "*",
    ]) expect(isScopedArn(arn), arn).toBe(false);
  });

  it("never writes a name pattern without the dash (ssd-workshop*)", () => {
    expect(templateText.match(/ssd-workshop\*/g) ?? []).toEqual([]);
    const old = withText("ecr:*:${AWS::AccountId}:repository/ssd-workshop-*", "ecr:*:${AWS::AccountId}:repository/ssd-workshop*");
    expect(deployGaps(old)).toContain("NamedWorkshopResources/ecr:*");
  });

  it("classifies reads", () => {
    expect(isRead("ec2:Describe*")).toBe(true);
    expect(isRead("apigateway:GET")).toBe(true);
    expect(isRead("cloudformation:*")).toBe(false);
    expect(isRead("s3:ListAllMyBuckets")).toBe(true);
  });

  it("keeps each managed policy under IAM's 6,144-character limit", () => {
    for (const id of ALL_POLICIES) expect(policySize(template, id), id).toBeLessThanOrEqual(6144);
  });

  // IAM validates a Resource/NotResource ARN on create and update; cfn-lint does not. The stack update after ticket
  // 2.9 failed on "IAM resource path must either be "*", root, or start with user/, ..." for role*/<name>, which
  // works only in a condition value (ArnNotLike aws:PrincipalArn).
  it("gives every IAM ARN in a Resource or NotResource a resource part IAM accepts (no role*/)", () => {
    expect(invalidIamResources(template)).toEqual([]);
    const broken = withText(
      "- !Sub arn:aws:iam::${AWS::AccountId}:role/ssd-workshop/ssd-workshop-builder\n",
      "- !Sub arn:aws:iam::${AWS::AccountId}:role*/ssd-workshop-builder\n",
    );
    expect(invalidIamResources(broken)).toEqual([`DeployPolicyRead/NoLauncherForSessions: arn:aws:iam::${ACCOUNT}:role*/ssd-workshop-builder`]);
    // Conditions are not path-validated: the boundary's role*/<name> values stay.
    expect(templateText).toContain(":role*/ssd-workshop-builds-launcher");
  });
});

describe("access stack: reads (H1)", () => {
  it("allows no read that returns secrets or full configuration on every resource", () => {
    expect(secretReadGaps(template, deployStatements(template), ACCEPTED_SECRET_READS)).toEqual([]);
    expect(secretReadGaps(template, boundaryStatements(template))).toEqual([]);
    // Without the owner's acceptance, the DescribeTaskDefinition grant is a gap.
    expect(secretReadGaps(template, deployStatements(template))).toEqual(["ecs:DescribeTaskDefinition"]);
  });

  it("fails on the old account-wide reads", () => {
    const lambda = withText("              - ecs:List*\n", "              - ecs:List*\n              - lambda:List*\n");
    expect(secretReadGaps(lambda, deployStatements(lambda), ACCEPTED_SECRET_READS)).toEqual(["lambda:ListFunctions"]);
    // The acceptance names one statement and the exact action: a wildcard elsewhere is still a gap.
    const ecs = withText("              - ecs:List*\n", "              - ecs:Describe*\n");
    expect(secretReadGaps(ecs, deployStatements(ecs), ACCEPTED_SECRET_READS)).toContain("ecs:DescribeTaskDefinition");
    const old = withText(
      "              - cloudformation:ListStacks\n",
      "              - cloudformation:Describe*\n              - cloudformation:List*\n              - apigateway:GET\n              - iam:Get*\n              - cloudfront:Get*\n              - ses:List*\n",
    );
    expect(secretReadGaps(old, deployStatements(old), ACCEPTED_SECRET_READS)).toEqual([
      "apigateway:GET", "cloudformation:DescribeStacks", "cloudformation:ListExports",
      "iam:GetAccountAuthorizationDetails", "iam:GetRole", "iam:GetRolePolicy", "iam:GetPolicyVersion",
      "cloudfront:GetDistributionConfig", "ses:ListContacts",
    ]);
    // ec2:Describe* stays account-wide only because user data is denied outside the project tag.
    const noDeny = withText("          - Sid: NoUserDataReads\n            Effect: Deny\n", "          - Sid: NoUserDataReads\n            Effect: Allow\n");
    expect(secretReadGaps(noDeny, deployStatements(noDeny), ACCEPTED_SECRET_READS)).toEqual(["ec2:DescribeInstanceAttribute", "ec2:DescribeLaunchTemplateVersions"]);
    // VPN connections carry pre-shared keys; the SES account carries contact addresses.
    const vpn = withText("          - Sid: NoVpnKeyReads\n            Effect: Deny\n", "          - Sid: NoVpnKeyReads\n            Effect: Allow\n");
    expect(secretReadGaps(vpn, deployStatements(vpn), ACCEPTED_SECRET_READS)).toEqual(["ec2:DescribeVpnConnections"]);
    const account = withText("              - ses:GetSendQuota\n", "              - ses:GetAccount\n              - ses:GetSendQuota\n");
    expect(secretReadGaps(account, deployStatements(account), ACCEPTED_SECRET_READS)).toEqual(["ses:GetAccount"]);
  });

  it("explicitly denies reading API keys", () => {
    const deny = deployStatements(template).find((s) => s.Sid === "NoApiKeyReads");
    expect(deny).toMatchObject({ Effect: "Deny", Action: "apigateway:GET", Resource: "arn:aws:apigateway:*::/apikeys*" });
    expect(deny?.Condition).toBeUndefined();
    for (const key of ["/apikeys", "/apikeys/abc123"]) expect(matches(text(deny?.Resource as Value), `arn:aws:apigateway:eu-central-1::${key}`)).toBe(true);
  });
});

describe("access stack: CloudFront parts without tags (H2)", () => {
  it("allows only creating them on Resource *, never update or delete", () => {
    const parts = deployStatements(template).find((s) => s.Sid === "CloudFrontUntaggableParts");
    const writes = list(parts?.Action).filter((a) => !isRead(a));
    expect(writes.every((a) => /^cloudfront:Create[A-Za-z]+$/.test(a)), writes.join()).toBe(true);
    for (const old of ["cloudfront:*CachePolicy*", "cloudfront:UpdateCachePolicy", "cloudfront:DeleteOriginAccessControl"]) {
      const loose = withText("              - cloudfront:CreateCachePolicy\n", `              - ${old}\n`);
      expect(deployGaps(loose), old).toContain(`CloudFrontUntaggableParts/${old}`);
    }
  });
});

// The try 3 statements: creates on Resource "*" and RunInstances interfaces with a request tag.
const OLD_EC2_CREATE =
  "          - Sid: Ec2CreateTagged\n            Effect: Allow\n" +
  "            Action: [ec2:CreateVpc, ec2:CreateSubnet, ec2:CreateSecurityGroup, ec2:CreateInternetGateway, ec2:CreateRouteTable, ec2:AllocateAddress, ec2:CreateLaunchTemplate, ec2:CreateVolume, ec2:CreateNatGateway, ec2:CreateVpcEndpoint]\n" +
  '            Resource: "*"\n            Condition:\n              StringEquals: {aws:RequestTag/project: ssd-workshop}\n';
const OLD_EC2_RUN =
  "          - Sid: Ec2RunInstancesNewResources\n            Effect: Allow\n            Action: ec2:RunInstances\n            Resource:\n" +
  "              - !Sub arn:aws:ec2:*:${AWS::AccountId}:instance/*\n              - !Sub arn:aws:ec2:*:${AWS::AccountId}:network-interface/*\n" +
  "            Condition:\n              StringEquals: {aws:RequestTag/project: ssd-workshop}\n";
const withOldEc2 = (old: string) => withText("          - Sid: Ec2NewTopLevel\n", `${old}          - Sid: Ec2NewTopLevel\n`);

describe("access stack: EC2 instances (H3)", () => {
  it("starts instances only from Amazon-owned images and with project network interfaces", () => {
    expect(runInstancesGaps(template)).toEqual([]);
    const anyImage = withText("              StringEquals: {ec2:Owner: amazon}\n", "              StringEquals: {ec2:Owner: aws-marketplace}\n");
    expect(runInstancesGaps(anyImage)).toEqual(["Ec2RunInstancesAmazonImages/image"]);
    // RunInstances on "*" with only a request tag: image and interfaces unconditioned.
    const onAny = withText("Action: [ec2:CreateVpc,", "Action: [ec2:RunInstances, ec2:CreateVpc,");
    expect(runInstancesGaps(onAny)).toEqual(["Ec2NewTopLevel/network-interface"]);
    expect(ec2ParentGaps(onAny)).toContain("Ec2NewTopLevel/RunInstances/network-interface");
    const anyAll = withOldEc2(OLD_EC2_CREATE.replace("Action: [ec2:CreateVpc,", "Action: [ec2:RunInstances, ec2:CreateVpc,"));
    expect(runInstancesGaps(anyAll)).toEqual(["Ec2CreateTagged/image", "Ec2CreateTagged/network-interface"]);
    // Try 3: new network interfaces with only the request tag (also true for existing ones).
    expect(runInstancesGaps(withOldEc2(OLD_EC2_RUN))).toEqual(["Ec2RunInstancesNewResources/network-interface"]);
  });
});

describe("access stack: EC2 parents (try 4)", () => {
  it("never covers a parent ARN of a create with only the request tag", () => {
    expect(ec2ParentGaps(template)).toEqual([]);
    expect(ec2ParentGaps(withOldEc2(OLD_EC2_CREATE))).toEqual([
      "Ec2CreateTagged/CreateVpc/ipam-pool", "Ec2CreateTagged/CreateVpc/ipv6pool-ec2",
      "Ec2CreateTagged/CreateSubnet/ipam-pool", "Ec2CreateTagged/CreateSubnet/vpc",
      "Ec2CreateTagged/CreateSecurityGroup/vpc", "Ec2CreateTagged/CreateRouteTable/vpc",
      "Ec2CreateTagged/AllocateAddress/ipam-pool", "Ec2CreateTagged/AllocateAddress/ipv4pool-ec2",
      "Ec2CreateTagged/CreateVolume/snapshot",
      "Ec2CreateTagged/CreateNatGateway/elastic-ip", "Ec2CreateTagged/CreateNatGateway/subnet", "Ec2CreateTagged/CreateNatGateway/vpc",
      "Ec2CreateTagged/CreateVpcEndpoint/route-table", "Ec2CreateTagged/CreateVpcEndpoint/security-group",
      "Ec2CreateTagged/CreateVpcEndpoint/subnet", "Ec2CreateTagged/CreateVpcEndpoint/vpc",
    ]);
    expect(ec2ParentGaps(withOldEc2(OLD_EC2_RUN))).toEqual(["Ec2RunInstancesNewResources/RunInstances/network-interface"]);
    // A subnet in another project's VPC: CreateSubnet next to vpc/* under a request tag.
    const subnet = withText("Action: [ec2:CreateVpc,", "Action: [ec2:CreateSubnet, ec2:CreateVpc,");
    expect(ec2ParentGaps(subnet)).toEqual(["Ec2NewTopLevel/CreateSubnet/vpc"]);
    // The general scope test also refuses a create on Resource "*" with only a request tag.
    expect(deployGaps(withOldEc2(OLD_EC2_CREATE))).toContain("Ec2CreateTagged/ec2:CreateSubnet");
  });

  it("requires the project tag on every parent and refuses volumes from snapshots", () => {
    const parents = deployStatements(template).find((s) => s.Sid === "Ec2ParentsTagged");
    expect(scopeOf(parents as Statement, template).resourceTag).toBe(true);
    const types = new Set(Object.values(EC2_PARENTS).flat());
    const listed = list(parents?.Resource).map(text);
    for (const p of ["vpc", "subnet", "security-group", "route-table", "elastic-ip", "network-interface", "launch-template"]) {
      expect(types.has(p), p).toBe(true);
      expect(listed.some((r) => matches(r, sampleEc2Arn(p))), p).toBe(true);
    }
    expect(denied(deployStatements(template), "arn:aws:ec2:*::snapshot/*", "ec2:CreateVolume")).toBe(true);
    const noDeny = deployStatements(template).filter((s) => s.Sid !== "Ec2NoVolumesFromSnapshots");
    expect(denied(noDeny, "arn:aws:ec2:*::snapshot/*", "ec2:CreateVolume")).toBe(false);
  });
});

describe("access stack: ECS, EventBridge, ACM and SES (try 4)", () => {
  it("runs workshop task definitions only on ssd-workshop-* clusters", () => {
    expect(ecsClusterGaps(deployStatements(template))).toEqual([]);
    expect(ecsClusterGaps(deployStatements(template).filter((s) => s.Sid !== "TasksOnWorkshopClustersOnly"))).toEqual(["ecs:RunTask"]);
    const anyCluster = withText('ArnNotLike: {ecs:cluster: !Sub "arn:aws:ecs:*:${AWS::AccountId}:cluster/ssd-workshop-*"}', 'ArnNotLike: {ecs:cluster: !Sub "arn:aws:ecs:*:${AWS::AccountId}:cluster/*"}');
    expect(ecsClusterGaps(deployStatements(anyCluster))).toEqual(["ecs:RunTask"]);
    // Services: the ARN holds the cluster name.
    const named = deployStatements(template).find((s) => s.Sid === "NamedWorkshopResources");
    expect(list(named?.Resource).map(text)).toContain("arn:aws:ecs:*:${AWS::AccountId}:service/ssd-workshop-*/*");
  });

  it("lets EventBridge rules match only ssd-workshop.* sources", () => {
    expect(eventRuleGaps(deployStatements(template))).toEqual([]);
    const without = deployStatements(template).filter((s) => !s.Sid.startsWith("Rules"));
    expect(eventRuleGaps(without)).toEqual(["events:source", "events:source-missing"]);
    const awsSources = withText("{events:source: ssd-workshop.*}", '{events:source: ["ssd-workshop.*", "aws.*"]}');
    expect(eventRuleGaps(deployStatements(awsSources))).toEqual(["events:source"]);
  });

  it("requests certificates only for workshop.rankly.games names", () => {
    expect(acmDomainGaps(deployStatements(template))).toEqual([]);
    const anyDomain = withAll(
      '              ForAllValues:StringLike:\n                acm:DomainNames: [workshop.rankly.games, "*.workshop.rankly.games"]\n              "Null": {acm:DomainNames: "false"}\n',
      "",
    );
    expect(acmDomainGaps(deployStatements(anyDomain))).toEqual(["CertificatesTagged", "CertificatesThroughCloudFormation"]);
    const noGuard = withAll('              "Null": {acm:DomainNames: "false"}\n', "");
    expect(acmDomainGaps(deployStatements(noGuard))).toEqual(["CertificatesTagged", "CertificatesThroughCloudFormation"]);
  });

  it("lets CloudFormation request a certificate without tags, then tag it (live: it sends no tags)", () => {
    // CloudFormation calls RequestCertificate without Tags and adds them with AddTagsToCertificate
    // (TagOnCreateThroughCloudFormation), so a request-tag condition alone refuses it.
    const viaCfn = (t: Template) =>
      deployStatements(t).filter(
        (s) =>
          s.Effect === "Allow" &&
          list(s.Action).some((a) => matches(a, "acm:RequestCertificate")) &&
          condValues(s.Condition, "StringEquals", "aws:RequestTag/project").length === 0,
      );
    const [s] = viaCfn(template);
    expect(s?.Sid).toBe("CertificatesThroughCloudFormation");
    expect(condValues(s?.Condition, "ForAnyValue:StringEquals", "aws:CalledVia")).toEqual(["cloudformation.amazonaws.com"]);
    expect(viaCfn(withText("ForAnyValue:StringEquals: {aws:CalledVia: [cloudformation.amazonaws.com]}", "StringEquals: {aws:RequestTag/project: ssd-workshop}"))).toEqual([]);
  });

  it("sends mail only through the workshop sender's identities", () => {
    expect(sesScopeGaps(claudeStatements(template))).toEqual([]);
    expect(sesScopeGaps(boundaryStatements(template))).toEqual([]);
    const old = withAll("              - !Sub arn:aws:ses:*:${AWS::AccountId}:identity/rankly.games\n", '              - "*"\n');
    expect(sesScopeGaps(claudeStatements(old))).toEqual(["SesForTesting"]);
    expect(sesScopeGaps(boundaryStatements(old))).toEqual(["SendCodes"]);
  });

  it("creates the tagged ssd-workshop-email configuration set, so sends never fall back to another project's default set", () => {
    const sets = Object.values(template.Resources).filter((r) => r.Type === "AWS::SES::ConfigurationSet");
    expect(sets.map((r) => r.Properties.Name)).toEqual(["ssd-workshop-email"]);
    expect(sets.map((r) => r.Properties.Tags)).toEqual([[{ Key: "project", Value: "ssd-workshop" }]]);
    const otherSet = withAll(
      "              - !Sub arn:aws:ses:${AWS::Region}:${AWS::AccountId}:configuration-set/ssd-workshop-email\n",
      "              - !Sub arn:aws:ses:${AWS::Region}:${AWS::AccountId}:configuration-set/*\n",
    );
    expect(sesScopeGaps(claudeStatements(otherSet))).toEqual(["SesForTesting"]);
    expect(sesScopeGaps(boundaryStatements(otherSet))).toEqual(["SendCodes"]);
  });

  it("ticket 3.34: sends only bounces and complaints of the workshop's set to the default bus, and one rule hands apps' ones to the counting function", () => {
    const destinations = Object.values(template.Resources).filter((r) => r.Type === "AWS::SES::ConfigurationSetEventDestination");
    expect(destinations.map((r) => r.Properties)).toEqual([
      {
        ConfigurationSetName: { Ref: "SesConfigurationSet" },
        EventDestination: {
          Name: "ssd-workshop-email-events",
          Enabled: true,
          MatchingEventTypes: ["bounce", "complaint"],
          EventBridgeDestination: { EventBusArn: { "Fn::Sub": "arn:aws:events:${AWS::Region}:${AWS::AccountId}:event-bus/default" } },
        },
      },
    ]);
    // No SNS (Franck: SNS is not used for this), and no other event destination.
    expect(templateText).not.toContain("SnsDestination");
    const rules = Object.values(template.Resources).filter((r) => r.Type === "AWS::Events::Rule");
    expect(rules).toHaveLength(1);
    const rule = rules[0]?.Properties as Record<string, unknown>;
    expect(rule["Name"]).toBe(APP_EMAIL_EVENTS_RULE_NAME);
    expect(rule["EventBusName"]).toBe("default");
    expect(rule["Tags"]).toEqual([{ Key: "project", Value: "ssd-workshop" }]);
    expect(rule["EventPattern"]).toEqual({
      source: ["aws.ses"],
      "detail-type": ["Email Bounced", "Email Complaint Received"],
      detail: { mail: { tags: { "ses:configuration-set": ["ssd-workshop-email"], "ssd-workshop-app": [{ exists: true }] } } },
    });
    // One target: the event function, in this account and region (its invoke permission names this rule's ARN).
    expect(rule["Targets"]).toEqual([
      { Id: APP_EMAIL_EVENTS_FUNCTION_NAME, Arn: { "Fn::Sub": `arn:aws:lambda:\${AWS::Region}:\${AWS::AccountId}:function:${APP_EMAIL_EVENTS_FUNCTION_NAME}` } },
    ]);
  });
});

describe("access stack: ECS network placement (ticket 2.2)", () => {
  const deploy = deployStatements(template);
  const boundary = boundaryStatements(template);
  const [subnetA, subnetB] = BUILDS_SUBNET_IDS;

  it("denies StartTask in the deploy policies; the boundary never allows it (its deny left in 3.32), also on a workshop cluster", () => {
    expect(denied(deploy, "*", "ecs:StartTask")).toBe(true);
    expect(allowsAction(boundary, "ecs:StartTask")).toEqual([]);
    for (const [name, stmts] of [["deploy", deploy], ["boundary", boundary]] as const) {
      expect(allowedBy(stmts, "ecs:StartTask", BUILDER_TASK_DEFINITION, { "ecs:cluster": WORKSHOP_CLUSTER, "aws:PrincipalArn": BUILD_LAUNCHER_ROLE_ARN }), name).toBe(false);
    }
    // Old pattern: StartTask only under the cluster deny, so a deploy principal could start one.
    const old = deploy.filter((s) => s.Sid !== "NoStartTask");
    expect(allowedBy(old, "ecs:StartTask", BUILDER_TASK_DEFINITION, { "ecs:cluster": WORKSHOP_CLUSTER })).toBe(true);
  });

  it("denies every action carrying ecs:subnet with a subnet outside the two workshop subnets (the boundary allows none of them)", () => {
    // Ticket 3.32: the boundary's copy of the deny left to make room; no Allow there covers any of these actions, so no
    // workload role can create or change a service anywhere, whatever its own policy says.
    for (const action of ECS_SUBNET_ACTIONS) {
      expect(allowsAction(boundary, action), action).toEqual([]);
      expect(allowedBy(boundary, action, WORKSHOP_SERVICE, { "ecs:subnet": [...BUILDS_SUBNET_IDS], "aws:PrincipalArn": BUILD_LAUNCHER_ROLE_ARN }), action).toBe(false);
    }
    for (const [name, stmts] of [["deploy", deploy]] as const) {
      const deny = stmts.find((s) => s.Sid === "ServicesInWorkshopSubnetsOnly");
      expect(deny?.Effect, name).toBe("Deny");
      // Exactly the actions that carry the key: no more (a key an action lacks is never
      // there, so the deny would be dead), no less (an action left out runs anywhere).
      expect([...list(deny?.Action)].sort(), name).toEqual([...ECS_SUBNET_ACTIONS].sort());
      for (const action of ECS_SUBNET_ACTIONS) {
        expect(statementApplies(deny as Statement, action, WORKSHOP_SERVICE, { "ecs:subnet": [OTHER_SUBNET] }), `${name} ${action}`).toBe(true);
        expect(statementApplies(deny as Statement, action, WORKSHOP_SERVICE, { "ecs:subnet": [subnetA as string, OTHER_SUBNET] }), `${name} ${action} mixed`).toBe(true);
        expect(statementApplies(deny as Statement, action, WORKSHOP_SERVICE, { "ecs:subnet": [...BUILDS_SUBNET_IDS] }), `${name} ${action} workshop`).toBe(false);
        // ForAnyValue: an update that does not touch the network carries no subnet.
        expect(statementApplies(deny as Statement, action, WORKSHOP_SERVICE, {}), `${name} ${action} no key`).toBe(false);
      }
    }
    // End to end for the deploy principals, who hold ecs:* on workshop services.
    for (const action of ECS_SUBNET_ACTIONS) {
      expect(allowedBy(deploy, action, WORKSHOP_SERVICE, { "ecs:subnet": [subnetA as string, subnetB as string] }), action).toBe(true);
      expect(allowedBy(deploy, action, WORKSHOP_SERVICE, { "ecs:subnet": [OTHER_SUBNET] }), action).toBe(false);
      expect(allowedBy(deploy, action, WORKSHOP_SERVICE, { "ecs:subnet": [subnetB as string, OTHER_SUBNET] }), action).toBe(false);
      expect(allowedBy(deploy, action, WORKSHOP_SERVICE, {}), action).toBe(true);
    }
    // Old pattern: without the deny, a service could run in another project's subnet.
    const old = deploy.filter((s) => s.Sid !== "ServicesInWorkshopSubnetsOnly");
    expect(allowedBy(old, "ecs:CreateService", WORKSHOP_SERVICE, { "ecs:subnet": [OTHER_SUBNET] })).toBe(true);
    // Try 1's pattern: only CreateService/UpdateService, so an Express Gateway service ran anywhere.
    const tryOne = withAll(
      "Action: [ecs:CreateService, ecs:UpdateService, ecs:CreateExpressGatewayService, ecs:UpdateExpressGatewayService]",
      "Action: [ecs:CreateService, ecs:UpdateService]",
    );
    expect(allowedBy(deployStatements(tryOne), "ecs:CreateExpressGatewayService", WORKSHOP_SERVICE, { "ecs:subnet": [OTHER_SUBNET] })).toBe(true);
    expect(allowedBy(deployStatements(tryOne), "ecs:UpdateExpressGatewayService", WORKSHOP_SERVICE, { "ecs:subnet": [OTHER_SUBNET] })).toBe(true);
  });

  it("writes no deny on a subnet key for RunTask or StartTask (they carry no ecs:subnet key)", () => {
    // ecs:subnet exists on CreateService/UpdateService and CreateExpressGatewayService/
    // UpdateExpressGatewayService; never on RunTask/StartTask. A negated operator on the missing
    // key would deny every RunTask; a ForAnyValue one would deny none.
    expect(ECS_SUBNET_ACTIONS).not.toContain("ecs:RunTask");
    expect(ECS_SUBNET_ACTIONS).not.toContain("ecs:StartTask");
    for (const s of [...deploy, ...boundary]) {
      if (!JSON.stringify(s.Condition ?? {}).includes("ecs:subnet")) continue;
      expect([...list(s.Action)].sort(), s.Sid).toEqual([...ECS_SUBNET_ACTIONS].sort());
    }
  });

  it("lets only the build launcher role start tasks under the boundary, on workshop clusters", () => {
    const launcher = { "ecs:cluster": WORKSHOP_CLUSTER, "aws:PrincipalArn": BUILD_LAUNCHER_ROLE_ARN };
    expect(allowedBy(boundary, "ecs:RunTask", BUILDER_TASK_DEFINITION, launcher)).toBe(true);
    expect(allowedBy(boundary, "ecs:RunTask", BUILDER_TASK_DEFINITION, { ...launcher, "aws:PrincipalArn": WORKLOAD_ROLE })).toBe(false);
    expect(allowedBy(boundary, "ecs:RunTask", BUILDER_TASK_DEFINITION, { ...launcher, "ecs:cluster": OTHER_CLUSTER })).toBe(false);
    expect(allowedBy(boundary, "ecs:RunTask", `${ECS_ARN}:task-definition/letters:1`, launcher)).toBe(false);
    // Tagging the new task: only the launcher, only as part of RunTask.
    const task = `${ECS_ARN}:task/ssd-workshop-builds/0123456789abcdef`;
    expect(allowedBy(boundary, "ecs:TagResource", task, { "ecs:CreateAction": "RunTask", "aws:PrincipalArn": BUILD_LAUNCHER_ROLE_ARN })).toBe(true);
    expect(allowedBy(boundary, "ecs:TagResource", task, { "aws:PrincipalArn": BUILD_LAUNCHER_ROLE_ARN })).toBe(false);
    expect(allowedBy(boundary, "ecs:TagResource", task, { "ecs:CreateAction": "RunTask", "aws:PrincipalArn": WORKLOAD_ROLE })).toBe(false);
    // Old pattern: without the principal pin, every workload role (participant code) could start tasks.
    const oldRun = boundary.map((s) => (s.Sid === "RunBuilds" ? { ...s, Condition: { ArnLike: s.Condition?.ArnLike ?? {} } } : s));
    expect(allowedBy(oldRun, "ecs:RunTask", BUILDER_TASK_DEFINITION, { ...launcher, "aws:PrincipalArn": WORKLOAD_ROLE })).toBe(true);
  });

  it("lets the deploy principals run tasks only on workshop clusters", () => {
    expect(allowedBy(deploy, "ecs:RunTask", BUILDER_TASK_DEFINITION, { "ecs:cluster": WORKSHOP_CLUSTER })).toBe(true);
    expect(allowedBy(deploy, "ecs:RunTask", BUILDER_TASK_DEFINITION, { "ecs:cluster": OTHER_CLUSTER })).toBe(false);
  });

  it("allows DescribeTaskDefinition (Resource * only) to the deploy principals, never in the boundary", () => {
    expect(allowedBy(deploy, "ecs:DescribeTaskDefinition", "*")).toBe(true);
    // AWS authorizes it only on Resource "*", so only a grant on "*" counts.
    const grants = deploy.filter((s) => s.Effect === "Allow" && list(s.Resource).map(text).includes("*") && list(s.Action).some((p) => matches(p, "ecs:DescribeTaskDefinition")));
    expect(grants.map((s) => s.Sid)).toEqual(["ActionsWithoutResourceScope"]);
    expect(boundary.filter((s) => s.Effect === "Allow" && list(s.Action).some((p) => matches(p, "ecs:DescribeTaskDefinition")))).toEqual([]);
    expect(allowedBy(boundary, "ecs:DescribeTaskDefinition", "*")).toBe(false);
  });

  it("uses exactly the subnet ids and launcher role of infra/lib/config.ts", () => {
    expect([...new Set(templateText.match(/subnet-[0-9a-f]+/g))].sort()).toEqual([...BUILDS_SUBNET_IDS].sort());
    // The README's CloudTrail check names them too.
    const readme = readFileSync(new URL("./README.md", import.meta.url), "utf8");
    expect([...new Set(readme.match(/subnet-[0-9a-f]{17}/g))].sort()).toEqual([...BUILDS_SUBNET_IDS].sort());
    const deny = deploy.find((s) => s.Sid === "ServicesInWorkshopSubnetsOnly");
    expect(condValues(deny?.Condition, "ForAnyValue:StringNotEquals", "ecs:subnet")).toEqual([...BUILDS_SUBNET_IDS]);
    expect(templateText.split(SERVICE_DENY_SUBNET_LIST)).toHaveLength(2);
    const pinned = boundary.filter((s) => s.Condition?.ArnEquals?.["aws:PrincipalArn"] !== undefined);
    expect(pinned.map((s) => s.Sid)).toEqual(["RunBuilds", "TagBuildsOnStart"]);
    for (const s of pinned) expect(condValues(s.Condition, "ArnEquals", "aws:PrincipalArn").map(live), s.Sid).toEqual([BUILD_LAUNCHER_ROLE_ARN]);
  });
});

describe("access stack: GitHub OIDC (try 4)", () => {
  it("lets only deploy.yml, on push to main, request an OIDC token", () => {
    expect(oidcWorkflowGaps(workflowFiles())).toEqual([]);
    expect(oidcWorkflowGaps({ "ci.yml": "permissions:\n  id-token: write\n" })).toEqual(["ci.yml/id-token"]);
    expect(oidcWorkflowGaps({ "x.yml": "permissions: write-all\n" })).toEqual(["x.yml/id-token"]);
    expect(oidcWorkflowGaps({ "deploy.yml": "on:\n  push:\n    branches: [main]\npermissions:\n  id-token: write\n" })).toEqual([]);
    expect(oidcWorkflowGaps({ "deploy.yml": "on:\n  push:\n    branches: [main]\n  pull_request_target:\n" })).toEqual(["deploy.yml/triggers"]);
    expect(oidcWorkflowGaps({ "deploy.yml": "on: [push, workflow_run]\n" })).toEqual(["deploy.yml/triggers"]);
  });
});

describe("access stack: Route53 (L6)", () => {
  it("needs record names, A/AAAA/CNAME types and a Null guard on both keys", () => {
    const noGuard = withText('              "Null":\n                route53:ChangeResourceRecordSetsNormalizedRecordNames: "false"\n', '              "Null":\n');
    expect(deployGaps(noGuard)).toContain("DnsOnlyWorkshopSubdomain/route53:ChangeResourceRecordSets");
    const txt = withText("RecordTypes: [A, AAAA, CNAME]", "RecordTypes: [A, AAAA, CNAME, NS]");
    expect(deployGaps(txt)).toContain("DnsOnlyWorkshopSubdomain/route53:ChangeResourceRecordSets");
  });
});

describe("access stack: S3 in this account only (L1)", () => {
  it("adds aws:ResourceAccount to every bucket grant (bucket names are global)", () => {
    expect(s3AccountGaps(deployStatements(template))).toEqual([]);
    expect(s3AccountGaps(boundaryStatements(template))).toEqual([]);
    const old = withAll("              StringEquals: {aws:ResourceAccount: !Ref AWS::AccountId}\n", "              StringEquals: {aws:ResourceAccount: \"*\"}\n");
    expect(s3AccountGaps(deployStatements(old))).toEqual(["WorkshopBuckets"]);
    expect(s3AccountGaps(boundaryStatements(old))).toEqual(["WorkshopBuckets"]);
    expect(s3AccountGaps(claudeStatements(template))).toEqual([]);
    expect(s3AccountGaps(claudeStatements(old))).toEqual(["WorkshopBucketReads"]);
  });
});

describe("access stack: sharing outside the account", () => {
  const stmts = deployStatements(template);

  it("denies resource policies, ACLs, function URLs and exports that CDK does not need", () => {
    expect(SHARING.filter((a) => !denied(stmts, "*", a))).toEqual([]);
    const without = stmts.filter((s) => s.Sid !== "NoExternalSharing");
    expect(SHARING.filter((a) => !denied(without, "*", a))).toEqual(SHARING);
  });

  it("carries the same denies in the boundary, for workload roles, or allows the action nowhere (try 4, ticket 3.32)", () => {
    const boundary = boundaryStatements(template);
    expect(BOUNDARY_SHARING.filter((a) => !denied(boundary, "*", a))).toEqual(BOUNDARY_SHARING_NEVER_ALLOWED);
    const arn = (service: string, resource: string) => `arn:aws:${service}:${REGION}:${ACCOUNT}:${resource}`;
    const NEVER_ON: Record<string, string[]> = {
      "secretsmanager:PutResourcePolicy": [arn("secretsmanager", "secret:ssd-workshop-github-AbCdEf"), arn("secretsmanager", "secret:ssd-workshop-x-AbCdEf")],
      "ecr:SetRepositoryPolicy": [arn("ecr", "repository/ssd-workshop-builder")],
      "lambda:AddLayerVersionPermission": [arn("lambda", "layer:ssd-workshop-x:1"), arn("lambda", `layer:${APP_SERVER_ROLE_PREFIX}ada:1`)],
      "sns:AddPermission": [arn("sns", "ssd-workshop-x")],
      "ssm:PutResourcePolicy": [arn("ssm", "parameter/ssd-workshop/apps/ada/K"), arn("ssm", "parameter/ssd-workshop/x")],
    };
    expect(Object.keys(NEVER_ON)).toEqual(BOUNDARY_SHARING_NEVER_ALLOWED);
    const principals = [BUILD_LAUNCHER_ROLE_ARN, `arn:aws:iam::${ACCOUNT}:role/ssd-workshop/${DEPLOYER_FUNCTION_NAME}`, `arn:aws:iam::${ACCOUNT}:role/ssd-workshop/${APP_SERVER_ROLE_PREFIX}ada`];
    for (const [action, resources] of Object.entries(NEVER_ON)) {
      for (const resource of [...resources, "*"]) {
        for (const principal of principals) {
          const ctx = { "aws:PrincipalArn": principal, [`aws:PrincipalTag/${APP_SERVER_APP_TAG}`]: "ada" };
          expect(allowedBy(boundary, action, resource, ctx), `${action} ${resource} ${principal}`).toBe(false);
        }
      }
    }
    // Since 3.32 try 2 (lambda:*Function* instead of lambda:*) no Allow names any of these actions.
    expect(BOUNDARY_SHARING_NEVER_ALLOWED.flatMap((a) => allowsAction(boundary, a))).toEqual([]);
    expect(denied(boundary, "*", "s3:PutBucketNotification")).toBe(false);
    const without = boundary.filter((s) => s.Sid !== "NoExternalSharing");
    expect(BOUNDARY_SHARING.filter((a) => !denied(without, "*", a))).toEqual(BOUNDARY_SHARING);
    // 3.32: app server functions are in the boundary now, so nobody may add a resource policy to one.
    expect(denied(boundary, "*", "lambda:AddPermission")).toBe(true);
    expect(allowedBy(boundary, "lambda:AddPermission", `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${APP_SERVER_ROLE_PREFIX}ada`, { "aws:PrincipalArn": `arn:aws:iam::${ACCOUNT}:role/ssd-workshop/${DEPLOYER_FUNCTION_NAME}` })).toBe(false);
    // The wildcards cover exactly the actions they replace.
    for (const a of ["s3:PutBucketAcl", "s3:PutObjectAcl", "s3:PutObjectVersionAcl", "lambda:CreateFunctionUrlConfig", "lambda:UpdateFunctionUrlConfig"]) expect(denied(boundary, "*", a), a).toBe(true);
    for (const a of ["s3:PutObject", "s3:PutBucketPolicy", "lambda:UpdateFunctionCode", "lambda:GetFunction"]) expect(denied(boundary, "*", a), a).toBe(false);
  });

  it("denies workload roles setting queue attributes (a queue Policy), deleting or purging queues (access review)", () => {
    const boundary = boundaryStatements(template);
    const QUEUE_WRITES = ["sqs:SetQueueAttributes", "sqs:DeleteQueue", "sqs:PurgeQueue"];
    for (const name of ["ssd-workshop-deploys", "ssd-workshop-builds", "ssd-workshop-other"]) {
      const queue = `arn:aws:sqs:${REGION}:${ACCOUNT}:${name}`;
      for (const a of QUEUE_WRITES) expect(allowedBy(boundary, a, queue, { "aws:PrincipalArn": WORKLOAD_ROLE }), `${a} ${name}`).toBe(false);
    }
    const without = boundary.filter((s) => s.Sid !== "NoExternalSharing");
    for (const a of QUEUE_WRITES) expect(denied(without, "*", a), a).toBe(false);
    // The deploy policies keep them: CloudFormation (the deploy role, no boundary) manages the queues.
    for (const a of QUEUE_WRITES) expect(denied(deployStatements(template), "*", a), a).toBe(false);
  });

  it("denies invoke permissions, event targets and subscriptions that leave the workshop", () => {
    expect(conditionalDeny(stmts, "lambda:AddPermission", "StringNotEquals", "lambda:Principal")?.Resource).toBe("*");
    const targets = conditionalDeny(stmts, "events:PutTargets", "ForAnyValue:ArnNotLike", "events:TargetArn");
    expect(condValues(targets?.Condition, "ForAnyValue:ArnNotLike", "events:TargetArn").map(subText)).toEqual(["arn:aws:*:*:${AWS::AccountId}:*"]);
    const subs = conditionalDeny(stmts, "sns:Subscribe", "StringNotLike", "sns:Endpoint");
    expect(condValues(subs?.Condition, "StringNotLike", "sns:Endpoint").map(subText).every(isScopedArn)).toBe(true);
  });

  it("grants no budget change (M5)", () => {
    const budgetWrites = [...stmts, ...boundaryStatements(template)].filter(
      (s) => s.Effect === "Allow" && list(s.Action).some((a) => a.startsWith("budgets:") && !isRead(a)),
    );
    expect(budgetWrites.map((s) => s.Sid)).toEqual([]);
  });
});

describe("access stack: self-protection (criterion 3)", () => {
  const deny = deployStatements(template).find((s) => s.Sid === "ProtectThisStack");

  it("explicitly denies stack updates, deletes and change sets on ssd-workshop-access", () => {
    expect(deny?.Effect).toBe("Deny");
    expect(list(deny?.Resource).map(text)).toEqual([
      "arn:aws:cloudformation:*:${AWS::AccountId}:stack/ssd-workshop-access/*",
    ]);
    const deniedHere = (action: string) =>
      deny?.Action !== undefined
        ? list(deny.Action).some((p) => matches(p, action))
        : !list(deny?.NotAction).some((p) => matches(p, action));
    for (const a of [
      "cloudformation:UpdateStack",
      "cloudformation:UpdateTerminationProtection",
      "cloudformation:DeleteStack",
      "cloudformation:CreateChangeSet",
      "cloudformation:ExecuteChangeSet",
      "cloudformation:CancelUpdateStack",
      "cloudformation:RollbackStack",
      "cloudformation:ContinueUpdateRollback",
      "cloudformation:SetStackPolicy",
    ]) {
      expect(deniedHere(a), a).toBe(true);
    }
  });

  it("attaches exactly the four deploy policies to the deploy role (ticket 2.12)", () => {
    expect(statements(template, "DeployPolicy")).toContain(deny);
    expect(template.Resources.DeployRole?.Properties.ManagedPolicyArns).toEqual(DEPLOY_POLICIES.map((p) => ({ Ref: p })));
    expect(DEPLOY_POLICIES.map((id) => template.Resources[id]?.Properties.ManagedPolicyName)).toEqual([
      "ssd-workshop-deploy", "ssd-workshop-deploy-edge", "ssd-workshop-deploy-ec2", "ssd-workshop-deploy-read",
    ]);
  });

  it("explicitly denies IAM writes on the deploy role, the Claude user and the six managed policies", () => {
    expect(identityGaps(deployStatements(template))).toEqual([]);
    // Old pattern: without the deny, role/ssd-workshop-* housekeeping reached the deploy role.
    const without = deployStatements(template).filter((s) => s.Sid !== "ProtectAccessIdentities");
    expect(identityGaps(without)).toContain("arn:aws:iam::${AWS::AccountId}:role/ssd-workshop-deploy/iam:UpdateAssumeRolePolicy");
    const noRead = withText("              - !Sub arn:aws:iam::${AWS::AccountId}:policy/ssd-workshop-deploy-read\n", "");
    expect(identityGaps(deployStatements(noRead))).toContain("arn:aws:iam::${AWS::AccountId}:policy/ssd-workshop-deploy-read/iam:DeletePolicy");
    const noSession = withText("              - !Sub arn:aws:iam::${AWS::AccountId}:policy/ssd-workshop-session\n", "");
    expect(identityGaps(deployStatements(noSession))).toContain("arn:aws:iam::${AWS::AccountId}:policy/ssd-workshop-session/iam:DeletePolicy");
  });

  it("keeps every role right on the /ssd-workshop/ path, so no Allow reaches the deploy role (H4)", () => {
    expect(deployRoleWrites(deployStatements(template))).toEqual([]);
    const old = withAll(":role/ssd-workshop/*", ":role/ssd-workshop-*");
    expect(deployRoleWrites(deployStatements(old))).toContain("WorkshopRolesHousekeeping/iam:UpdateAssumeRolePolicy");
    expect(deployRoleWrites(deployStatements(old))).toContain("PassWorkshopRolesToWorkshopServices/iam:PassRole");
  });

  it("lets CloudFormation check that a workshop role does not exist yet (iam:GetRole without the path)", () => {
    // Before CreateRole, CloudFormation calls GetRole by name. For a role that does not exist yet,
    // IAM checks role/<name> without the path, so role/ssd-workshop/* does not match it.
    const allowsGetRole = (t: Template) =>
      deployStatements(t).some(
        (s) =>
          s.Effect === "Allow" &&
          list(s.Action).some((a) => matches(a, "iam:GetRole")) &&
          list(s.Resource).map(text).some((r) => matches(r, "arn:aws:iam::${AWS::AccountId}:role/ssd-workshop-site-deploy")),
      );
    expect(allowsGetRole(template)).toBe(true);
    expect(allowsGetRole(withText(":role/ssd-workshop-*\n", ":role/ssd-workshop/*\n"))).toBe(false);
  });

  it("denies assuming other roles, session tags and source identities (H4)", () => {
    for (const a of ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"]) {
      expect(denied(deployStatements(template), "*", a), a).toBe(true);
      expect(denied(deployStatements(template).filter((s) => s.Sid !== "NoSelfAssume"), "*", a), a).toBe(false);
    }
  });

  it("lets iam:PassRole hand workshop roles only to the services the workshop uses", () => {
    expect(passRoleGaps(deployStatements(template))).toEqual([]);
    const old = withText("iam:UpdateAssumeRolePolicy, iam:CreateInstanceProfile", "iam:UpdateAssumeRolePolicy, iam:PassRole, iam:CreateInstanceProfile");
    expect(passRoleGaps(deployStatements(old))).toEqual(["WorkshopRolesHousekeeping"]);
  });
});

describe("access stack: permissions boundary (criterion 4)", () => {
  const boundaryActions = ["iam:CreateRole", "iam:PutRolePolicy", "iam:AttachRolePolicy"];

  it("allows role creation and role policy changes only with the ssd-workshop-boundary boundary", () => {
    const granting = deployStatements(template).filter(
      (s) => s.Effect === "Allow" && list(s.Action).some((p) => boundaryActions.some((a) => matches(p, a))),
    );
    expect(granting.map((s) => s.Sid)).toEqual(["WorkshopRolesWithBoundaryOnly"]);
    for (const s of granting) {
      expect(s.Condition).toEqual({ StringEquals: { "iam:PermissionsBoundary": { Ref: "BoundaryPolicy" } } });
    }
    expect(template.Resources.BoundaryPolicy?.Properties.ManagedPolicyName).toBe("ssd-workshop-boundary");
  });

  it("explicitly denies removing or replacing a boundary", () => {
    for (const a of ["iam:DeleteRolePermissionsBoundary", "iam:PutRolePermissionsBoundary"]) {
      const hit = unconditionalDenies(deployStatements(template)).find((s) => s.Action !== undefined && list(s.Action).some((p) => matches(p, a)));
      expect(hit && list(hit.Resource).map(text), a).toEqual(["*"]);
    }
  });

  it("scopes every boundary write like the deploy policies, with its own exception list (M1)", () => {
    expect(boundaryGaps(template)).toEqual([]);
    const metrics = boundaryStatements(template).find((s) => s.Sid === "WorkshopMetrics");
    expect(metrics?.Condition).toEqual({ StringEquals: { "cloudwatch:namespace": "ssd-workshop" } });
    // Old pattern: build, image and invalidation rights on Resource *.
    const old = withText(
      "            Action: ecs:RunTask\n            Resource: !Sub arn:aws:ecs:${AWS::Region}:${AWS::AccountId}:task-definition/ssd-workshop-*:*\n",
      '            Action: [ecs:RunTask, cloudfront:CreateInvalidation]\n            Resource: "*"\n',
    );
    expect(boundaryGaps(old)).toEqual(["RunBuilds/ecs:RunTask", "RunBuilds/cloudfront:CreateInvalidation"]);
    const heartbeat = withText(
      "            Action: ssm:UpdateInstanceInformation\n            Resource: !Sub arn:aws:ec2:${AWS::Region}:${AWS::AccountId}:instance/*\n            Condition:\n              StringEquals: {aws:ResourceTag/project: ssd-workshop}\n",
      '            Action: ssm:UpdateInstanceInformation\n            Resource: "*"\n',
    );
    expect(boundaryGaps(heartbeat)).toEqual(["K3sNodeHeartbeat/ssm:UpdateInstanceInformation"]);
  });

  it("lets a workload role pass only /ssd-workshop/ roles, and only to ECS tasks, or app server roles to Lambda (M4, ticket 3.32)", () => {
    const boundary = boundaryStatements(template);
    expect(passRoleGaps(boundary.filter((s) => s.Sid !== "AppServerFunctions"), ["ecs-tasks.amazonaws.com"])).toEqual([]);
    expect(allowsAction(boundary, "iam:PassRole")).toEqual(["PassWorkshopRoles", "AppServerFunctions"]);
    const appRole = `arn:aws:iam::${ACCOUNT}:role/ssd-workshop/${APP_SERVER_ROLE_PREFIX}ada`;
    const pass = (resource: string, service: string) => allowedBy(boundary, "iam:PassRole", resource, { "iam:PassedToService": service });
    expect(pass(appRole, "lambda.amazonaws.com")).toBe(true);
    for (const service of ["ecs-tasks.amazonaws.com", "ec2.amazonaws.com", "scheduler.amazonaws.com"]) expect(pass(appRole, service), service).toBe(service === "ecs-tasks.amazonaws.com");
    for (const other of [WORKLOAD_ROLE, `arn:aws:iam::${ACCOUNT}:role/ssd-workshop/${DEPLOYER_FUNCTION_NAME}`, `arn:aws:iam::${ACCOUNT}:role/${APP_SERVER_ROLE_PREFIX}ada`]) {
      expect(pass(other, "lambda.amazonaws.com"), other).toBe(false);
    }
    const old = withText("              StringEquals: {iam:PassedToService: ecs-tasks.amazonaws.com}\n", "");
    expect(passRoleGaps(boundaryStatements(old).filter((s) => s.Sid !== "AppServerFunctions"), ["ecs-tasks.amazonaws.com"])).toEqual(["PassWorkshopRoles"]);
    // Without its condition an app server role could be passed to any service.
    const anyService = withText("              StringEqualsIfExists: {iam:PassedToService: lambda.amazonaws.com}\n", "");
    expect(allowedBy(boundaryStatements(anyService), "iam:PassRole", appRole, { "iam:PassedToService": "ec2.amazonaws.com" })).toBe(true);
  });

  it("names every boundary data resource with an ssd-workshop- prefix", () => {
    const loose = boundaryStatements(template)
      .filter((s) => s.Sid === "WorkshopData" || s.Sid === "WorkshopBuckets")
      .flatMap((s) => list(s.Resource).map(text))
      .filter((r) => !isScopedArn(r));
    expect(loose).toEqual([]);
  });
});

describe("access stack: deploy role trust", () => {
  it("trusts only GitHub Actions of kifbv/ssd-workshop on main (no GitHub environments)", () => {
    // GitHub sends this repository's subject in the ID form owner@ownerId/repo@repoId.
    expect(template.Parameters.GitHubRepo?.Default).toBe("kifbv@7999713/ssd-workshop@1467373954");
    const trust = template.Resources.DeployRole?.Properties.AssumeRolePolicyDocument as { Statement: Statement[] };
    expect(trust.Statement).toHaveLength(1);
    const [s] = trust.Statement;
    expect(s).toMatchObject({ Effect: "Allow", Action: "sts:AssumeRoleWithWebIdentity" });
    expect(s?.Condition).toEqual({
      StringEquals: {
        "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
        "token.actions.githubusercontent.com:sub": { "Fn::Sub": "repo:${GitHubRepo}:ref:refs/heads/main" },
      },
    });
  });
});

describe("policy sizes", () => {
  it("prints the size of each managed policy", () => {
    const sizes = Object.fromEntries(ALL_POLICIES.map((id) => [id, policySize(template, id)]));
    console.log(`policy sizes (limit 6144): ${JSON.stringify(sizes)}`);
    if (process.env["PRINT_BOUNDARY"]) console.log(JSON.stringify(resolve((template.Resources["BoundaryPolicy"]?.Properties as { PolicyDocument: unknown }).PolicyDocument)));
    expect(Object.keys(sizes)).toHaveLength(7);
  });
});

// Ticket 2.12 (Franck's choice, 2026-11-24): Claude sessions are read-only plus Bedrock, test emails and log
// queries, so only deploys from main change live apps.
// Reads a session must never get: table items (participants' email addresses), stream records, queue messages,
// secret values and parameters; nor invoking a function (it runs with the function's rights). Nor (try 2) the
// "Get" actions that return credentials or secrets although isRead counts them as reads: registry and package
// login tokens, temporary AWS credentials, S3 Access Grants credentials, Windows passwords and instance consoles.
const SESSION_FORBIDDEN = [
  "dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query", "dynamodb:Scan", "dynamodb:PartiQLSelect",
  "dynamodb:ExportTableToPointInTime", "dynamodb:GetRecords", "dynamodb:GetShardIterator",
  "sqs:ReceiveMessage", "secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue",
  "ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath", "ssm:GetParameterHistory",
  "lambda:InvokeFunction",
  "ecr:GetAuthorizationToken", "ecr-public:GetAuthorizationToken", "codeartifact:GetAuthorizationToken",
  "sts:GetFederationToken", "sts:GetSessionToken", "sso:GetRoleCredentials", "s3:GetDataAccess",
  "ec2:GetPasswordData", "ec2:GetConsoleOutput", "ec2:GetConsoleScreenshot",
  // Try 3: launch template data (user data), instance access details, cluster credentials, identity pool credentials.
  "ec2:GetLaunchTemplateData", "lightsail:GetInstanceAccessDetails", "redshift:GetClusterCredentials",
  "redshift:GetClusterCredentialsWithIAM", "cognito-identity:GetCredentialsForIdentity", "cognito-identity:GetOpenIdToken",
];
// True when a Deny statement of the set applies to the request (whatever the Allows say).
const deniedBy = (stmts: Statement[], action: string, resource: string, ctx: Ctx = {}) =>
  stmts.some((s) => s.Effect === "Deny" && statementApplies(s, action, resource, ctx));
// Every Allow action of a set of statements that is neither a read nor a listed exception, as "Sid/action".
function sessionWrites(stmts: Statement[]): string[] {
  return stmts
    .filter((s) => s.Effect === "Allow")
    .flatMap((s) =>
      s.NotAction !== undefined || s.NotResource !== undefined
        ? [`${s.Sid}/NotAction-or-NotResource`]
        : list(s.Action).filter((a) => !isRead(a) && !(`${s.Sid}/${a}` in SESSION_EXCEPTIONS)).map((a) => `${s.Sid}/${a}`),
    );
}
// Every forbidden read an Allow grants (any resource, wildcards included), as "Sid/action".
function sessionForbiddenReads(stmts: Statement[]): string[] {
  return stmts
    .filter((s) => s.Effect === "Allow")
    .flatMap((s) => SESSION_FORBIDDEN.filter((f) => list(s.Action).some((p) => matches(p, f))).map((f) => `${s.Sid}/${f}`));
}
// Session statements not limited to workshop names (or a workshop function ARN), Bedrock and SES aside (own tests).
function sessionScopeGaps(t: Template): string[] {
  return statements(t, "SessionPolicy")
    .filter((s) => s.Effect === "Allow" && !["Bedrock", "SesForTesting"].includes(s.Sid))
    .filter((s) => {
      const sc = scopeOf(s, t);
      return !(sc.names || sc.functionArn);
    })
    .map((s) => s.Sid);
}

describe("access stack: Claude sessions read-only (ticket 2.12)", () => {
  const claude = claudeStatements(template);
  const CLAUDE = { "aws:ResourceAccount": "Ref:AWS::AccountId", "aws:PrincipalArn": `arn:aws:iam::${ACCOUNT}:user/ssd-workshop-claude` };
  const fn = (name: string) => `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${name}`;
  const TABLE = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${TABLE_NAME}`;
  const API_STACK = `arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/${STACK_NAMES.api}/1234abcd`;

  it("attaches only ssd-workshop-deploy-read and ssd-workshop-session to the Claude user, never a deploy write policy", () => {
    const arns = template.Resources.ClaudeUser?.Properties.ManagedPolicyArns;
    expect(arns).toEqual(CLAUDE_POLICIES.map((p) => ({ Ref: p })));
    for (const id of ["DeployPolicy", "DeployPolicyEdge", "DeployPolicyEc2"]) expect(arns, id).not.toContainEqual({ Ref: id });
    expect(template.Resources.SessionPolicy?.Properties.ManagedPolicyName).toBe("ssd-workshop-session");
    // No other identity carries the session policy.
    const holders = Object.entries(template.Resources)
      .filter(([, r]) => list(r.Properties.ManagedPolicyArns as unknown).some((a) => JSON.stringify(a) === '{"Ref":"SessionPolicy"}'))
      .map(([id]) => id);
    expect(holders).toEqual(["ClaudeUser"]);
  });

  it("allows the Claude user only reads, Bedrock invoke, SES send from the workshop sender and log queries", () => {
    expect(sessionWrites(claude)).toEqual([]);
    const put = withText("\"s3:Get*Configuration\", \"s3:List*\"]\n", "\"s3:Get*Configuration\", \"s3:List*\", s3:PutObject]\n");
    expect(sessionWrites(claudeStatements(put))).toEqual(["WorkshopBucketReads/s3:PutObject"]);
    const wildcard = withText("              - lambda:GetFunction\n", "              - lambda:*\n");
    expect(sessionWrites(claudeStatements(wildcard))).toEqual(["WorkshopResourceReads/lambda:*"]);
    // An exception counts only in its own statement.
    const moved = withText("              - lambda:GetFunction\n", "              - logs:StartQuery\n");
    expect(sessionWrites(claudeStatements(moved))).toEqual(["WorkshopResourceReads/logs:StartQuery"]);
    // The deploy rule's scope check agrees (Bedrock and SES are the user's only unscoped non-reads).
    expect(unscopedWrites(template, claude, SESSION_EXCEPTIONS)).toEqual([]);
  });

  it("grants the Claude user no table item, stream record, queue message, secret value or parameter read", () => {
    expect(sessionForbiddenReads(claude)).toEqual([]);
    const items = withText("              - dynamodb:DescribeTable\n", "              - dynamodb:Get*\n");
    expect(sessionForbiddenReads(claudeStatements(items))).toEqual(["WorkshopResourceReads/dynamodb:GetItem", "WorkshopResourceReads/dynamodb:GetRecords", "WorkshopResourceReads/dynamodb:GetShardIterator"]);
    const receive = withText("              - sqs:GetQueueAttributes\n", "              - sqs:ReceiveMessage\n");
    expect(sessionForbiddenReads(claudeStatements(receive))).toEqual(["WorkshopResourceReads/sqs:ReceiveMessage"]);
    const secret = withText("              - dynamodb:ListTagsOfResource\n              - secretsmanager:DescribeSecret\n", "              - dynamodb:ListTagsOfResource\n              - secretsmanager:Get*\n");
    expect(sessionForbiddenReads(claudeStatements(secret))).toEqual(["WorkshopResourceReads/secretsmanager:GetSecretValue"]);
    expect(secretReadGaps(template, claude)).toEqual([]);
  });

  it("grants the Claude user no credential-returning read, also through a wildcard (try 2)", () => {
    expect(sessionForbiddenReads(claude)).toEqual([]);
    const ecr = withText("              - ecr:DescribeRepositories\n", "              - ecr:Get*\n");
    expect(sessionForbiddenReads(claudeStatements(ecr))).toEqual(["WorkshopResourceReads/ecr:GetAuthorizationToken"]);
    // The old bucket read s3:Get* also named S3 Access Grants' credentials.
    const s3 = withText("[\"s3:GetObject*\", \"s3:GetBucket*\", \"s3:Get*Configuration\", \"s3:List*\"]", "[\"s3:Get*\", \"s3:List*\"]");
    expect(sessionForbiddenReads(claudeStatements(s3))).toEqual(["WorkshopBucketReads/s3:GetDataAccess"]);
    const sts = withText("              - ecr:DescribeRepositories\n", "              - sts:Get*\n");
    expect(sessionForbiddenReads(claudeStatements(sts))).toEqual(["WorkshopResourceReads/sts:GetFederationToken", "WorkshopResourceReads/sts:GetSessionToken"]);
    const ec2 = withText("              - ec2:Describe*\n", "              - ec2:Describe*\n              - ec2:Get*\n");
    expect(sessionForbiddenReads(claudeStatements(ec2))).toEqual(["ReadsWithoutSecrets/ec2:GetPasswordData", "ReadsWithoutSecrets/ec2:GetConsoleOutput", "ReadsWithoutSecrets/ec2:GetConsoleScreenshot", "ReadsWithoutSecrets/ec2:GetLaunchTemplateData"]);
    // The bucket reads still cover objects, bucket settings and listings.
    const OBJECT = `arn:aws:s3:::${APPS_BUCKET_NAME}/apps/someone/index.html`;
    for (const action of ["s3:GetObject", "s3:GetObjectTagging", "s3:GetBucketPolicy", "s3:GetLifecycleConfiguration", "s3:GetEncryptionConfiguration", "s3:ListBucket"]) {
      expect(allowedBy(claude, action, action.includes("Object") ? OBJECT : `arn:aws:s3:::${APPS_BUCKET_NAME}`, CLAUDE), action).toBe(true);
    }
  });

  it("denies the Claude user assuming any role or getting federation tokens, even if a trust policy names it (try 2)", () => {
    const ROLE_NAMING_THE_USER = `arn:aws:iam::${ACCOUNT}:role/ssd-workshop/ssd-workshop-left-over`;
    const OTHER_ROLE = `arn:aws:iam::${ACCOUNT}:role/letters-admin`;
    const FED = `arn:aws:sts::${ACCOUNT}:federated-user/x`;
    for (const [action, resource] of [
      ["sts:AssumeRole", ROLE_NAMING_THE_USER], ["sts:AssumeRole", OTHER_ROLE], ["sts:AssumeRole", "*"],
      ["sts:TagSession", ROLE_NAMING_THE_USER], ["sts:SetSourceIdentity", ROLE_NAMING_THE_USER],
      ["sts:GetFederationToken", FED], ["sts:GetFederationToken", "*"],
    ] as const) expect(deniedBy(claude, action, resource, CLAUDE), `${action} ${resource}`).toBe(true);
    // An explicit deny, so a trust policy naming the user (no identity allow needed in-account) cannot override it,
    // nor a later Allow on the session policy.
    const loose = withText("          - Sid: WorkshopEventSourceMappingReads\n", "          - Sid: Assume\n            Effect: Allow\n            Action: [\"sts:*\"]\n            Resource: \"*\"\n          - Sid: WorkshopEventSourceMappingReads\n");
    expect(allowedBy(claudeStatements(loose), "sts:AssumeRole", ROLE_NAMING_THE_USER, CLAUDE)).toBe(false);
    expect(allowedBy(claudeStatements(loose), "sts:GetFederationToken", FED, CLAUDE)).toBe(false);
    // Without it (and try 3's catch-all, which denies it too) nothing on the user would deny it (the deploy policies'
    // NoSelfAssume is not attached).
    for (const sid of ["NoAssumeForSessions", "OnlyReadsForSessions"]) {
      const only = claude.filter((s) => s.Sid === sid);
      expect(deniedBy(only, "sts:AssumeRole", ROLE_NAMING_THE_USER, CLAUDE), sid).toBe(true);
      expect(deniedBy(only, "sts:GetFederationToken", FED, CLAUDE), sid).toBe(true);
    }
    const without = claude.filter((s) => s.Sid !== "NoAssumeForSessions" && s.Sid !== "OnlyReadsForSessions");
    expect(deniedBy(without, "sts:AssumeRole", ROLE_NAMING_THE_USER, CLAUDE)).toBe(false);
    expect(deniedBy(without, "sts:GetFederationToken", FED, CLAUDE)).toBe(false);
  });

  it("denies the Claude user project-tagged instances' user data and launch template versions (try 2)", () => {
    const TAGGED = { ...CLAUDE, "aws:ResourceTag/project": "ssd-workshop" };
    const INSTANCE = `arn:aws:ec2:${REGION}:${ACCOUNT}:instance/i-0abc`;
    const TEMPLATE = `arn:aws:ec2:${REGION}:${ACCOUNT}:launch-template/lt-0abc`;
    for (const [action, resource] of [
      ["ec2:DescribeInstanceAttribute", INSTANCE], ["ec2:DescribeLaunchTemplateVersions", TEMPLATE],
      ["ec2:DescribeSpotFleetRequests", "*"], ["ec2:DescribeSpotInstanceRequests", "*"],
    ] as const) {
      expect(allowedBy(claude, action, resource, TAGGED), action).toBe(false);
      // NoUserDataReads alone lets the project's own ones through.
      expect(allowedBy(statements(template, "DeployPolicyRead"), action, resource, TAGGED), action).toBe(true);
    }
    expect(allowedBy(claude, "ec2:DescribeInstances", "*", TAGGED)).toBe(true);
  });

  it("limits the session reads to workshop names", () => {
    expect(sessionScopeGaps(template)).toEqual([]);
    const loose = withText("              - !Sub arn:aws:logs:${AWS::Region}:${AWS::AccountId}:log-group:/ecs/ssd-workshop-*\n          - Sid: WorkshopResourceReads", "              - \"*\"\n          - Sid: WorkshopResourceReads");
    expect(sessionScopeGaps(loose)).toEqual(["WorkshopLogReads"]);
    // Any provider's foundation model, any region (Franck, 2026-11-25: benchmarks of other models for the builder,
    // global profiles route anywhere); inference profiles only eu.* or global.* (an us.* or apac.* profile is refused).
    const model = (region: string) => `arn:aws:bedrock:${region}::foundation-model/anthropic.claude-sonnet-4-6`;
    for (const region of ["eu-central-1", "us-east-1"]) expect(allowedBy(claude, "bedrock:InvokeModel", model(region), CLAUDE), region).toBe(true);
    const profile = (id: string) => `arn:aws:bedrock:${REGION}:${ACCOUNT}:inference-profile/${id}`;
    for (const id of ["eu.anthropic.claude-sonnet-4-6", "global.anthropic.claude-sonnet-4-6", "eu.amazon.nova-pro-v1:0"]) expect(allowedBy(claude, "bedrock:InvokeModel", profile(id), CLAUDE), id).toBe(true);
    for (const id of ["us.anthropic.claude-sonnet-4-6", "apac.anthropic.claude-sonnet-4-6"]) expect(allowedBy(claude, "bedrock:InvokeModel", profile(id), CLAUDE), id).toBe(false);
    const bedrock = statements(template, "SessionPolicy").find((s) => s.Sid === "Bedrock");
    expect(list(bedrock?.Resource).map(text)).toEqual([
      "arn:aws:bedrock:*::foundation-model/*",
      "arn:aws:bedrock:*:${AWS::AccountId}:inference-profile/eu.*",
      "arn:aws:bedrock:*:${AWS::AccountId}:inference-profile/global.*",
    ]);
  });

  it("moves Bedrock and SES from the deploy policies to the session policy", () => {
    const grants = (stmts: Statement[], service: string) =>
      stmts.filter((s) => s.Effect === "Allow" && list(s.Action).some((a) => a.startsWith(service))).map((s) => s.Sid);
    expect(grants(deployStatements(template), "bedrock:Invoke")).toEqual([]);
    expect(grants(deployStatements(template), "ses:Send")).toEqual([]);
    expect(grants(statements(template, "SessionPolicy"), "bedrock:Invoke")).toEqual(["Bedrock"]);
    expect(grants(statements(template, "SessionPolicy"), "ses:Send")).toEqual(["SesForTesting"]);
  });

  it("keeps the 2.6 and 2.9 session denies on the Claude user, and adds the 2.12 ones", () => {
    const denies = claude.filter((s) => s.Effect === "Deny").map((s) => s.Sid);
    for (const sid of [
      "NoLauncherForSessions", "NoBuildQueueForSessions", "NoBuildTasksForSessions", "NoEventSourcesForSessions",
      "NoBuildCheckScheduleForSessions", "NoBuildsClusterTasksForSessions", "NoBuildsClusterServicesForSessions", "NoGitHubKey",
      "NoAssumeForSessions", "NoUserDataForSessions",
      "OnlyReadsForSessions", "NoAccessStackEventsForSessions", "NoVerifiedAccessForSessions",
    ]) expect(denies, sid).toContain(sid);
  });

  it("hides the budget address from DescribeStacks, which sessions may call on ssd-workshop-access (try 2)", () => {
    expect(template.Parameters.BudgetEmail?.NoEcho).toBe(true);
    // The session's stack reads do reach the access stack.
    expect(allowedBy(claude, "cloudformation:DescribeStacks", `arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/ssd-workshop-access/1234abcd`, CLAUDE)).toBe(true);
  });

  it("names all seven managed policies in ProtectAccessIdentities", () => {
    const protect = statements(template, "DeployPolicy").find((s) => s.Sid === "ProtectAccessIdentities");
    const policies = list(protect?.Resource).map(text).filter((r) => r.includes(":policy/"));
    expect(policies).toEqual(ALL_POLICIES.map((id) => `arn:aws:iam::\${AWS::AccountId}:policy/${String(template.Resources[id]?.Properties.ManagedPolicyName)}`));
    expect(policies).toHaveLength(7);
  });

  it("refuses the session the live writes of the README check, and allows its reads (request by request)", () => {
    const refused: [string, string][] = [
      ["lambda:UpdateFunctionConfiguration", fn(SIGN_IN_CODE_FUNCTION_NAME)],
      ["lambda:UpdateFunctionCode", fn(SIGN_IN_CODE_FUNCTION_NAME)],
      ["lambda:InvokeFunction", fn(SIGN_IN_CODE_FUNCTION_NAME)],
      ["s3:PutObject", `arn:aws:s3:::${APPS_BUCKET_NAME}/apps/someone/index.html`],
      ["s3:PutBucketPolicy", `arn:aws:s3:::${APPS_BUCKET_NAME}`],
      ["dynamodb:Scan", TABLE],
      ["dynamodb:PutItem", TABLE],
      ["cloudformation:UpdateStack", API_STACK],
      ["cloudformation:DescribeStacks", `arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/letters/1234abcd`],
      ["sqs:SendMessage", `arn:aws:sqs:${REGION}:${ACCOUNT}:ssd-workshop-api-ai.fifo`],
      ["iam:PassRole", `arn:aws:iam::${ACCOUNT}:role/ssd-workshop/ssd-workshop-api-sign-in-code`],
      ["ecs:RunTask", `arn:aws:ecs:${REGION}:${ACCOUNT}:task-definition/ssd-workshop-builder:3`],
      ["ecs:DescribeTaskDefinition", "*"],
      ["ecs:DescribeTasks", `arn:aws:ecs:${REGION}:${ACCOUNT}:task/ssd-workshop-builds/abc`],
      ["cloudfront:UpdateDistribution", `arn:aws:cloudfront::${ACCOUNT}:distribution/E2TOZV0ERAXKZ9`],
    ];
    for (const [action, resource] of refused) expect(allowedBy(claude, action, resource, CLAUDE), `${action} ${resource}`).toBe(false);
    const allowed: [string, string][] = [
      ["cloudformation:DescribeStacks", API_STACK],
      ["cloudformation:GetTemplate", API_STACK],
      ["logs:FilterLogEvents", `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:/aws/lambda/${SIGN_IN_CODE_FUNCTION_NAME}:*`],
      ["logs:GetLogEvents", `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:${SIGN_IN_CODE_FUNCTION_NAME}:log-stream:2026/11/24/abc`],
      ["logs:StartLiveTail", `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:/ecs/ssd-workshop-builder`],
      ["lambda:GetFunctionConfiguration", fn(SIGN_IN_CODE_FUNCTION_NAME)],
      ["dynamodb:DescribeTable", TABLE],
      ["s3:GetObject", `arn:aws:s3:::${APPS_BUCKET_NAME}/apps/someone/index.html`],
      ["bedrock:InvokeModel", `arn:aws:bedrock:${REGION}:${ACCOUNT}:inference-profile/eu.anthropic.claude-sonnet-4-6`],
    ];
    for (const [action, resource] of allowed) expect(allowedBy(claude, action, resource, CLAUDE), `${action} ${resource}`).toBe(true);
    // The deploy role keeps its writes.
    const DEPLOY = { ...CLAUDE, "aws:PrincipalArn": `arn:aws:iam::${ACCOUNT}:role/ssd-workshop-deploy` };
    expect(allowedBy(deployStatements(template), "lambda:UpdateFunctionConfiguration", fn(SIGN_IN_CODE_FUNCTION_NAME), DEPLOY)).toBe(true);
    expect(allowedBy(deployStatements(template), "cloudformation:UpdateStack", API_STACK, DEPLOY)).toBe(true);
  });
});

// Ticket 2.12 try 3 (access review). The wildcard Allows the Claude user holds today, keyed "Sid/action": a new
// wildcard (an `ec2:Get*` would name ec2:GetPasswordData) must be added here on purpose, after a look at what it expands to.
const SESSION_WILDCARDS = [
  "ReadsWithoutSecrets/ec2:Describe*", "ReadsWithoutSecrets/ecs:List*", "ReadsWithoutSecrets/route53:ListHostedZones*",
  "ReadsWithoutSecrets/servicequotas:Get*", "ReadsWithoutSecrets/servicequotas:List*",
  "WorkshopIamReads/iam:Get*", "WorkshopIamReads/iam:List*", "WorkshopDistributionReads/cloudfront:GetDistribution*",
  "WorkshopStackReads/cloudformation:Describe*", "WorkshopStackReads/cloudformation:Get*", "WorkshopStackReads/cloudformation:List*",
  "WorkshopBucketReads/s3:GetObject*", "WorkshopBucketReads/s3:GetBucket*", "WorkshopBucketReads/s3:Get*Configuration",
  "WorkshopBucketReads/s3:List*",
];
function unpinnedSessionWildcards(stmts: Statement[]): string[] {
  return stmts
    .filter((s) => s.Effect === "Allow")
    .flatMap((s) => list(s.Action).filter((a) => /[*?]/.test(a)).map((a) => `${s.Sid}/${a}`))
    .filter((k) => !SESSION_WILDCARDS.includes(k));
}
// Allows on the user that OnlyReadsForSessions denies on purpose (try 3): the budget (its subscribers hold Franck's
// address) and SES identity reads (other projects' identities; the smoke test does not use them).
const DENIED_BY_THE_CATCH_ALL = [
  "ReadsWithoutSecrets/ses:GetEmailIdentity", "ReadsWithoutSecrets/ses:ListEmailIdentities", "WorkshopBudgetRead/budgets:ViewBudget",
];
const READ_VERB = /^(Describe|List|Get|View|Validate)/;
// What is wrong with the catch-all deny: missing, conditional or not on Resource "*"; a NotAction entry that is not a
// service:action pattern; a wildcard whose fixed part does not start with a read verb (so it could name a write); an
// exact entry that is neither a read nor a session exception; an entry naming a forbidden read.
function catchAllGaps(stmts: Statement[]): string[] {
  const deny = stmts.find((s) => s.Sid === "OnlyReadsForSessions");
  if (deny?.Effect !== "Deny" || deny.Action !== undefined || deny.Condition !== undefined || list(deny.Resource).map(text).join() !== "*") {
    return ["OnlyReadsForSessions/not-a-catch-all"];
  }
  const exceptions = Object.keys(SESSION_EXCEPTIONS).map((k) => k.split("/")[1]);
  return list(deny.NotAction).flatMap((p) => {
    const [service = "", name = "", ...rest] = p.split(":");
    if (!/^[a-z0-9-]+$/.test(service) || !/^[A-Za-z*?]+$/.test(name) || rest.length > 0) return [`${p}/not-an-action-pattern`];
    const fixed = name.split(/[*?]/)[0] ?? "";
    const wildcard = fixed !== name;
    const gaps: string[] = [];
    if (wildcard ? !READ_VERB.test(fixed) : !isRead(p) && !exceptions.includes(p)) gaps.push(`${p}/not-a-read`);
    for (const f of SESSION_FORBIDDEN) if (matches(p, f)) gaps.push(`${p}/${f}`);
    return gaps;
  });
}
// Allow actions of the user that no NotAction entry covers (so the catch-all denies them), as "Sid/action".
function uncoveredAllows(stmts: Statement[]): string[] {
  const notAction = list(stmts.find((s) => s.Sid === "OnlyReadsForSessions")?.NotAction);
  return stmts
    .filter((s) => s.Effect === "Allow")
    .flatMap((s) => list(s.Action).filter((a) => !notAction.some((p) => matches(p, a))).map((a) => `${s.Sid}/${a}`));
}
// IAM resources that could give the user rights besides its two managed policies (try 3).
const IAM_RESOURCES: Record<string, string[]> = {
  "AWS::IAM::ManagedPolicy": ALL_POLICIES,
  "AWS::IAM::Role": ["DeployRole"],
  "AWS::IAM::User": ["ClaudeUser"],
  "AWS::IAM::OIDCProvider": ["GitHubOidcProvider"],
};
function iamShapeGaps(t: Template): string[] {
  const gaps: string[] = [];
  const keys = Object.keys(t.Resources.ClaudeUser?.Properties ?? {}).sort();
  if (keys.join() !== "ManagedPolicyArns,Tags,UserName") gaps.push(`ClaudeUser/${keys.join("+")}`);
  for (const [id, r] of Object.entries(t.Resources)) {
    if (r.Type === "AWS::IAM::ManagedPolicy") for (const k of ["Users", "Groups", "Roles"]) if (k in r.Properties) gaps.push(`${id}/${k}`);
  }
  const iam = Object.entries(t.Resources).filter(([, r]) => r.Type.startsWith("AWS::IAM::"));
  for (const type of new Set(iam.map(([, r]) => r.Type))) {
    const ids = iam.filter(([, r]) => r.Type === type).map(([id]) => id).sort();
    if (ids.join() !== [...(IAM_RESOURCES[type] ?? [])].sort().join()) gaps.push(`${type}/${ids.join("+")}`);
  }
  return gaps;
}

describe("access stack: Claude sessions read-only, access review (ticket 2.12 try 3)", () => {
  const claude = claudeStatements(template);
  const RECIPIENTS = ["success@simulator.amazonses.com"];
  const CLAUDE = {
    "aws:ResourceAccount": "Ref:AWS::AccountId",
    "aws:PrincipalArn": `arn:aws:iam::${ACCOUNT}:user/ssd-workshop-claude`,
    "aws:ResourceTag/project": "ssd-workshop",
    "ses:FromAddress": "ssd-workshop@rankly.games",
    "ses:Recipients": RECIPIENTS,
  };
  const fn = (name: string) => `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${name}`;
  const stack = (name: string) => `arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/${name}/1234abcd`;
  const ACCESS_STACK = stack("ssd-workshop-access");
  const LOG_GROUP = `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:/aws/lambda/${SIGN_IN_CODE_FUNCTION_NAME}`;
  const SES_RESOURCES = [
    `arn:aws:ses:${REGION}:${ACCOUNT}:identity/ssd-workshop@rankly.games`,
    `arn:aws:ses:${REGION}:${ACCOUNT}:identity/rankly.games`,
    `arn:aws:ses:${REGION}:${ACCOUNT}:configuration-set/ssd-workshop-email`,
  ];
  const BUDGET = `arn:aws:budgets::${ACCOUNT}:budget/ssd-workshop-monthly`;
  // A loose Allow on the user, standing for a resource policy left by an earlier session (no identity Allow needed).
  const LOOSE_ALLOW = "          - Sid: Anything\n            Effect: Allow\n            Action: \"*\"\n            Resource: \"*\"\n";
  const withLooseAllow = (t = templateText) =>
    claudeStatements(loadTemplate(t.replace("          - Sid: WorkshopEventSourceMappingReads\n", `${LOOSE_ALLOW}          - Sid: WorkshopEventSourceMappingReads\n`)));
  const loose = withLooseAllow();

  // Every AWS call of `npm run smoke -- bedrock|quota|ses` and `npm run eval` (platform/src/smoke/main.ts,
  // platform/src/eval/main.ts and build.ts through the builder's Bedrock proxy), and the reads a session uses.
  const NEEDED: [string, string][] = [
    ["bedrock:InvokeModel", `arn:aws:bedrock:${REGION}:${ACCOUNT}:inference-profile/eu.anthropic.claude-sonnet-4-6`],
    ["bedrock:InvokeModel", "arn:aws:bedrock:eu-west-1::foundation-model/anthropic.claude-sonnet-4-6"],
    ["bedrock:InvokeModelWithResponseStream", `arn:aws:bedrock:${REGION}:${ACCOUNT}:inference-profile/eu.anthropic.claude-sonnet-4-6`],
    ...SES_RESOURCES.map((r): [string, string] => ["ses:SendEmail", r]),
    ["servicequotas:ListServiceQuotas", "*"], ["servicequotas:ListAWSDefaultServiceQuotas", "*"], ["servicequotas:GetServiceQuota", "*"],
    ["cloudformation:DescribeStacks", stack(STACK_NAMES.api)], ["cloudformation:DescribeStacks", ACCESS_STACK],
    ["cloudformation:DescribeStackEvents", stack(STACK_NAMES.api)], ["cloudformation:ListStacks", "*"],
    ["logs:FilterLogEvents", LOG_GROUP], ["logs:StartLiveTail", LOG_GROUP], ["logs:StartQuery", LOG_GROUP],
    ["logs:GetQueryResults", LOG_GROUP], ["logs:DescribeLogGroups", "*"],
    ["s3:GetObject", `arn:aws:s3:::${SITE_BUCKET_NAME}/index.html`], ["s3:ListBucket", `arn:aws:s3:::${APPS_BUCKET_NAME}`],
    ["ec2:DescribeSubnets", "*"],
    ["route53:ListResourceRecordSets", "arn:aws:route53:::hostedzone/HostedZoneId"],
    ["cloudfront:ListInvalidations", `arn:aws:cloudfront::${ACCOUNT}:distribution/E2TOZV0ERAXKZ9`],
    ["apigateway:GET", `arn:aws:apigateway:${REGION}::/apis/abc123`],
    ["dynamodb:DescribeTable", `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${TABLE_NAME}`],
    ["iam:GetRole", `arn:aws:iam::${ACCOUNT}:role/ssd-workshop/ssd-workshop-api-sign-in-code`],
    ["iam:ListAttachedRolePolicies", `arn:aws:iam::${ACCOUNT}:role/ssd-workshop/ssd-workshop-api-sign-in-code`],
    ["ce:GetCostAndUsage", "*"], ["ce:GetCostForecast", "*"],
    ["lambda:GetFunctionConfiguration", fn(SIGN_IN_CODE_FUNCTION_NAME)], ["ecs:ListClusters", "*"],
    ["acm:ListCertificates", "*"], ["ses:GetSendQuota", "*"], ["bedrock:ListInferenceProfiles", "*"],
  ];
  const WRITES: [string, string][] = [
    ["s3:PutObject", `arn:aws:s3:::${SITE_BUCKET_NAME}/index.html`],
    ["sqs:SendMessage", `arn:aws:sqs:${REGION}:${ACCOUNT}:ssd-workshop-api-ai.fifo`],
    ["sns:Publish", `arn:aws:sns:${REGION}:${ACCOUNT}:ssd-workshop-alerts`],
    ["lambda:UpdateFunctionCode", fn(SIGN_IN_CODE_FUNCTION_NAME)],
    ["lambda:InvokeFunction", fn(SIGN_IN_CODE_FUNCTION_NAME)],
    ["iam:PassRole", `arn:aws:iam::${ACCOUNT}:role/ssd-workshop/ssd-workshop-api-sign-in-code`],
    ["dynamodb:PutItem", `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${TABLE_NAME}`],
    ["ses:SendRawEmail", SES_RESOURCES[0] ?? ""],
    ["kms:Decrypt", "*"],
  ];

  it("denies the user everything but its reads and exceptions, even if a resource policy grants it (finding 1)", () => {
    expect(catchAllGaps(claude)).toEqual([]);
    for (const [action, resource] of WRITES) {
      expect(allowedBy(loose, action, resource, CLAUDE), `${action} ${resource}`).toBe(false);
      expect(deniedBy(claude, action, resource, CLAUDE), `${action} ${resource}`).toBe(true);
    }
    // So are the credential-returning and item reads, whatever grants them.
    for (const action of SESSION_FORBIDDEN) expect(allowedBy(loose, action, "*", CLAUDE), action).toBe(false);
    // Without the catch-all, the loose Allow would let them through.
    const without = loose.filter((s) => s.Sid !== "OnlyReadsForSessions");
    for (const [action, resource] of WRITES) expect(allowedBy(without, action, resource, CLAUDE), `${action} ${resource}`).toBe(true);
  });

  it("still allows every call of the smoke test, the eval and the session reads (finding 1)", () => {
    for (const [action, resource] of NEEDED) {
      expect(allowedBy(claude, action, resource, CLAUDE), `${action} ${resource}`).toBe(true);
      expect(allowedBy(loose, action, resource, CLAUDE), `${action} ${resource}`).toBe(true);
    }
    // The catch-all covers every Allow of the user but the ones denied on purpose.
    expect(uncoveredAllows(claude)).toEqual(DENIED_BY_THE_CATCH_ALL);
  });

  it("lets the catch-all spare only reads and the session exceptions (each NotAction entry checked)", () => {
    expect(catchAllGaps(claude)).toEqual([]);
    const mutate = (from: string, to: string) => catchAllGaps(claudeStatements(withText(from, to)));
    // A wildcard that could name a write, a forbidden read, a write by name, a malformed pattern.
    expect(mutate("\"sqs:Get*\", \"sqs:List*\"", "\"sqs:*\", \"sqs:List*\"")).toEqual(["sqs:*/not-a-read", "sqs:*/sqs:ReceiveMessage"]);
    expect(mutate("\"ec2:Describe*\", \"ecs:Describe*\"", "\"ec2:Describe*\", \"ec2:Get*\", \"ecs:Describe*\"")).toEqual([
      "ec2:Get*/ec2:GetPasswordData", "ec2:Get*/ec2:GetConsoleOutput", "ec2:Get*/ec2:GetConsoleScreenshot", "ec2:Get*/ec2:GetLaunchTemplateData",
    ]);
    expect(mutate("\"dynamodb:Describe*\", \"dynamodb:List*\"", "\"dynamodb:Describe*\", \"dynamodb:Get*\"")).toEqual(["dynamodb:Get*/dynamodb:GetItem", "dynamodb:Get*/dynamodb:GetRecords", "dynamodb:Get*/dynamodb:GetShardIterator"]);
    expect(mutate("ses:GetSendQuota, ses:SendEmail,", "ses:GetSendQuota, ses:SendEmail, ses:SendRawEmail,")).toEqual(["ses:SendRawEmail/not-a-read"]);
    expect(mutate("\"sqs:Get*\", \"sqs:List*\"", "\"sqs:Get*\", \"sqs:List*\", \"S*\"")).toEqual(["S*/not-an-action-pattern"]);
    expect(mutate("\"ce:GetCost*\"", "\"ce:G*\"")).toEqual(["ce:G*/not-a-read"]);
    // A condition or a narrower resource would let the rest through.
    expect(mutate("              \"dynamodb:Describe*\", \"dynamodb:List*\", \"scheduler:Get*\", \"scheduler:List*\"]\n            Resource: \"*\"\n",
      "              \"dynamodb:Describe*\", \"dynamodb:List*\", \"scheduler:Get*\", \"scheduler:List*\"]\n            Resource: arn:aws:s3:::x\n")).toEqual(["OnlyReadsForSessions/not-a-catch-all"]);
  });

  it("refuses any new wildcard Allow on the user, so a future ec2:Get* fails (finding 2)", () => {
    expect(unpinnedSessionWildcards(claude)).toEqual([]);
    const ec2 = withText("              - ec2:Describe*\n", "              - ec2:Describe*\n              - ec2:Get*\n");
    expect(unpinnedSessionWildcards(claudeStatements(ec2))).toEqual(["ReadsWithoutSecrets/ec2:Get*"]);
    const lambda = withText("              - lambda:GetFunction\n", "              - lambda:Get*\n");
    expect(unpinnedSessionWildcards(claudeStatements(lambda))).toEqual(["WorkshopResourceReads/lambda:Get*"]);
    // The new forbidden entries are caught through a wildcard too.
    expect(sessionForbiddenReads(claudeStatements(ec2))).toContain("ReadsWithoutSecrets/ec2:GetLaunchTemplateData");
  });

  it("gives the user rights only through its two managed policies (finding 2)", () => {
    expect(iamShapeGaps(template)).toEqual([]);
    const user = "      UserName: ssd-workshop-claude\n";
    const userWith = (line: string) => iamShapeGaps(withText(user, `${user}${line}`));
    expect(userWith("      Policies: [{PolicyName: x, PolicyDocument: {Version: \"2012-10-17\", Statement: []}}]\n")).toEqual(["ClaudeUser/ManagedPolicyArns+Policies+Tags+UserName"]);
    expect(userWith("      Groups: [admins]\n")).toEqual(["ClaudeUser/Groups+ManagedPolicyArns+Tags+UserName"]);
    expect(userWith("      PermissionsBoundary: arn:aws:iam::aws:policy/AdministratorAccess\n")).toEqual(["ClaudeUser/ManagedPolicyArns+PermissionsBoundary+Tags+UserName"]);
    const policyWith = (name: string, line: string) => {
      const anchor = `      ManagedPolicyName: ${name}\n`;
      return iamShapeGaps(withText(anchor, `${anchor}${line}`));
    };
    expect(policyWith("ssd-workshop-session", "      Users: [ssd-workshop-claude]\n")).toEqual(["SessionPolicy/Users"]);
    expect(policyWith("ssd-workshop-deploy", "      Users: [ssd-workshop-claude]\n")).toEqual(["DeployPolicy/Users"]);
    expect(policyWith("ssd-workshop-deploy-edge", "      Groups: [admins]\n")).toEqual(["DeployPolicyEdge/Groups"]);
    expect(policyWith("ssd-workshop-deploy-ec2", "      Roles: [some-role]\n")).toEqual(["DeployPolicyEc2/Roles"]);
    const anchor = "  SesConfigurationSet:\n";
    const withResource = (type: string, props: string) => iamShapeGaps(withText(anchor, `  Extra:\n    Type: ${type}\n    Properties: ${props}\n${anchor}`));
    expect(withResource("AWS::IAM::Policy", "{PolicyName: x, Users: [ssd-workshop-claude], PolicyDocument: {}}")).toEqual(["AWS::IAM::Policy/Extra"]);
    expect(withResource("AWS::IAM::UserPolicy", "{UserName: ssd-workshop-claude, PolicyName: x, PolicyDocument: {}}")).toEqual(["AWS::IAM::UserPolicy/Extra"]);
    expect(withResource("AWS::IAM::Group", "{GroupName: x}")).toEqual(["AWS::IAM::Group/Extra"]);
    expect(withResource("AWS::IAM::UserToGroupAddition", "{GroupName: x, Users: [ssd-workshop-claude]}")).toEqual(["AWS::IAM::UserToGroupAddition/Extra"]);
    expect(withResource("AWS::IAM::ManagedPolicy", "{PolicyDocument: {}}")).toEqual([`AWS::IAM::ManagedPolicy/${[...ALL_POLICIES, "Extra"].sort().join("+")}`]);
    expect(withResource("AWS::IAM::Role", "{AssumeRolePolicyDocument: {}}")).toEqual(["AWS::IAM::Role/DeployRole+Extra"]);
  });

  it("keeps the budget address from sessions: no budget read, no access stack events (finding 3)", () => {
    expect(allowedBy(claude, "budgets:ViewBudget", BUDGET, CLAUDE)).toBe(false);
    expect(allowedBy(loose, "budgets:ViewBudget", BUDGET, CLAUDE)).toBe(false);
    // The deploy role keeps it (deploy-read alone).
    expect(allowedBy(statements(template, "DeployPolicyRead"), "budgets:ViewBudget", BUDGET, CLAUDE)).toBe(true);
    for (const action of ["cloudformation:DescribeStackEvents", "cloudformation:DescribeEvents", "cloudformation:DescribeStackResourceDrifts"]) {
      expect(allowedBy(claude, action, ACCESS_STACK, CLAUDE), action).toBe(false);
      expect(allowedBy(claude, action, stack(STACK_NAMES.api), CLAUDE), action).toBe(true);
    }
    expect(allowedBy(claude, "cloudformation:DescribeEvents", `arn:aws:cloudformation:${REGION}:${ACCOUNT}:changeSet/cdk-deploy/abc`, CLAUDE)).toBe(false);
    // Without the deny the access stack's events were readable.
    const without = claude.filter((s) => s.Sid !== "NoAccessStackEventsForSessions");
    expect(allowedBy(without, "cloudformation:DescribeStackEvents", ACCESS_STACK, CLAUDE)).toBe(true);
  });

  it("sends test emails only with SendEmail and only to SessionTestRecipients, which defaults to the SES simulator (finding 4)", () => {
    const parameter = template.Parameters.SessionTestRecipients;
    expect(parameter?.Type).toBe("CommaDelimitedList");
    expect(parameter?.Default).toBe("success@simulator.amazonses.com");
    const ses = statements(template, "SessionPolicy").find((s) => s.Sid === "SesForTesting");
    expect(list(ses?.Action)).toEqual(["ses:SendEmail"]);
    expect(ses?.Condition?.["ForAllValues:StringLike"]?.["ses:Recipients"]).toEqual({ Ref: "SessionTestRecipients" });
    expect(ses?.Condition?.Null?.["ses:Recipients"]).toBe("false");
    expect(sesScopeGaps(claude)).toEqual([]);
    const noRecipients: Ctx = Object.fromEntries(Object.entries(CLAUDE).filter(([k]) => k !== "ses:Recipients"));
    for (const r of SES_RESOURCES) {
      expect(allowedBy(claude, "ses:SendEmail", r, CLAUDE), r).toBe(true);
      expect(allowedBy(claude, "ses:SendEmail", r, { ...CLAUDE, "ses:Recipients": ["someone@example.com"] }), r).toBe(false);
      expect(allowedBy(claude, "ses:SendEmail", r, { ...CLAUDE, "ses:Recipients": [...RECIPIENTS, "someone@example.com"] }), r).toBe(false);
      expect(allowedBy(claude, "ses:SendEmail", r, noRecipients), r).toBe(false);
      expect(allowedBy(claude, "ses:SendRawEmail", r, CLAUDE), r).toBe(false);
    }
    // Without the Null guard a send without recipients would pass ForAllValues.
    const noNull = withText("              \"Null\": {ses:Recipients: \"false\"}\n", "");
    expect(allowedBy(claudeStatements(noNull), "ses:SendEmail", SES_RESOURCES[0] ?? "", noRecipients)).toBe(true);
    // The repository holds no address but the simulator's in the stack (Franck enters his at apply time).
    const addresses = (templateText.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/g) ?? []).filter((a) => a !== "ssd-workshop@rankly.games");
    expect([...new Set(addresses)]).toEqual(["success@simulator.amazonses.com"]);
  });

  it("denies the user other projects' Verified Access settings and SES identities (finding 5)", () => {
    for (const action of ["ec2:DescribeVerifiedAccessTrustProviders", "ec2:DescribeVerifiedAccessInstances", "ec2:DescribeVerifiedAccessEndpoints"]) {
      expect(allowedBy(claude, action, "*", CLAUDE), action).toBe(false);
    }
    expect(allowedBy(claude.filter((s) => s.Sid !== "NoVerifiedAccessForSessions"), "ec2:DescribeVerifiedAccessTrustProviders", "*", CLAUDE)).toBe(true);
    for (const action of ["ses:ListEmailIdentities", "ses:GetEmailIdentity"]) {
      expect(allowedBy(claude, action, "*", CLAUDE), action).toBe(false);
      expect(allowedBy(statements(template, "DeployPolicyRead"), action, "*", CLAUDE), action).toBe(true);
    }
    // Accepted: costs, the rankly.games zone and the other EC2 describes stay readable.
    for (const [action, resource] of [["ce:GetCostAndUsage", "*"], ["route53:ListResourceRecordSets", "arn:aws:route53:::hostedzone/HostedZoneId"], ["ec2:DescribeVpcs", "*"]] as const) {
      expect(allowedBy(claude, action, resource, CLAUDE), action).toBe(true);
    }
  });

  it("keeps the session policy under 6,144 characters", () => {
    expect(policySize(template, "SessionPolicy")).toBeLessThanOrEqual(6144);
  });
});

describe("access stack: the GitHub App's key (ticket 2.6)", () => {
  const deploy = deployStatements(template);
  const boundary = boundaryStatements(template);
  const SECRET = `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:ssd-workshop-github-AbCdEf`;
  const OTHER = `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:ssd-workshop-other-AbCdEf`;
  const LAUNCHER_WITHOUT_PATH = `arn:aws:iam::${ACCOUNT}:role/${BUILD_LAUNCHER_FUNCTION_NAME}`;
  // Every Secrets Manager action, per servicereference secretsmanager.json v1.5
  // (servicereference.us-east-1.amazonaws.com/v1/secretsmanager/secretsmanager.json), read 2026-11-24.
  const SECRETSMANAGER_ACTIONS = [
    "AcceptCrossAccountReplication", "AssociateCrossAccountReplica", "BatchGetSecretValue", "CancelRotateSecret",
    "CreateSecret", "DeleteResourcePolicy", "DeleteSecret", "DescribeSecret", "DisassociateCrossAccountReplica",
    "GetRandomPassword", "GetResourcePolicy", "GetSecretValue", "ListResourcePolicies", "ListSecretVersionIds",
    "ListSecrets", "PutResourcePolicy", "PutSecretValue", "RemoveRegionsFromReplication", "ReplicateSecretToRegions",
    "RestoreSecret", "RotateSecret", "StopReplicationToReplica", "TagResource", "UntagResource", "UpdateSecret",
    "UpdateSecretVersionStage", "ValidateResourcePolicy",
  ].map((a) => `secretsmanager:${a}`);
  // What CloudFormation needs to create, describe and tag the secret, plus reads that hold no value.
  // GetRandomPassword and ListSecrets name no secret, so a deny on the secret never reaches them.
  const STILL_ALLOWED = [
    "CreateSecret", "DescribeSecret", "TagResource", "UntagResource", "GetResourcePolicy", "ListSecretVersionIds",
    "ValidateResourcePolicy",
  ].map((a) => `secretsmanager:${a}`);
  const NO_RESOURCE = ["secretsmanager:GetRandomPassword", "secretsmanager:ListSecrets"];

  it("denies the deploy principals every other action on the key, new AWS actions included", () => {
    const deny = deploy.find((s) => s.Sid === "NoGitHubKey");
    expect(deny?.Effect).toBe("Deny");
    expect(deny?.Action, "a NotAction list, so actions AWS adds later are denied too").toBeUndefined();
    for (const action of SECRETSMANAGER_ACTIONS.filter((a) => !STILL_ALLOWED.includes(a) && !NO_RESOURCE.includes(a))) {
      expect(statementApplies(deny as Statement, action, SECRET, {}), action).toBe(true);
      expect(allowedBy(deploy, action, SECRET), action).toBe(false);
    }
    expect(statementApplies(deny as Statement, "secretsmanager:SomeFutureAction", SECRET, {})).toBe(true);
    // Without the deny they could (secretsmanager:* on ssd-workshop-*).
    const old = deploy.filter((s) => s.Sid !== "NoGitHubKey");
    expect(allowedBy(old, "secretsmanager:GetSecretValue", SECRET)).toBe(true);
  });

  it("still lets CloudFormation create, describe and tag it, and leaves other workshop secrets as they were", () => {
    for (const action of ["secretsmanager:CreateSecret", "secretsmanager:DescribeSecret", "secretsmanager:TagResource"]) {
      expect(allowedBy(deploy, action, SECRET), action).toBe(true);
    }
    expect(allowedBy(deploy, "secretsmanager:GetSecretValue", OTHER)).toBe(true);
  });

  it("lets no workload role read the key but the build launcher (with or without its path)", () => {
    const read = "secretsmanager:GetSecretValue";
    expect(allowedBy(boundary, read, SECRET, { "aws:PrincipalArn": WORKLOAD_ROLE })).toBe(false);
    expect(allowedBy(boundary, read, SECRET, { "aws:PrincipalArn": BUILD_LAUNCHER_ROLE_ARN })).toBe(true);
    expect(allowedBy(boundary, read, SECRET, { "aws:PrincipalArn": LAUNCHER_WITHOUT_PATH })).toBe(true);
    // Ticket 3.32: the read is an Allow for the launcher only, so no workload role reads any other workshop secret
    // either (none does), and the launcher reads only the key.
    expect(allowedBy(boundary, read, OTHER, { "aws:PrincipalArn": WORKLOAD_ROLE })).toBe(false);
    expect(allowedBy(boundary, read, OTHER, { "aws:PrincipalArn": BUILD_LAUNCHER_ROLE_ARN })).toBe(false);
    expect(allowsAction(boundary, read)).toEqual(["GitHubKeyForTheLauncherOnly"]);
    for (const lookalike of [`arn:aws:iam::${ACCOUNT}:role/ssd-workshop/x-${BUILD_LAUNCHER_FUNCTION_NAME}`, `arn:aws:iam::${ACCOUNT}:role/ssd-workshop/${BUILD_LAUNCHER_FUNCTION_NAME}x`]) {
      expect(allowedBy(boundary, read, SECRET, { "aws:PrincipalArn": lookalike }), lookalike).toBe(false);
    }
    // No other Secrets Manager action is allowed to any workload role.
    for (const action of SECRETSMANAGER_ACTIONS.filter((a) => a !== read)) expect(allowsAction(boundary, action), action).toEqual([]);
    // Without its condition every workload role could read the key.
    const old = withText('              ArnLike: {aws:PrincipalArn: !Sub "arn:aws:iam::${AWS::AccountId}:role*/ssd-workshop-builds-launcher"}\n          # RunTask with tags', "          # RunTask with tags");
    expect(allowedBy(boundaryStatements(old), read, SECRET, { "aws:PrincipalArn": WORKLOAD_ROLE })).toBe(true);
  });

  describe("Claude sessions cannot reach the key through the launcher (Franck, 2026-11-24)", () => {
    // Request context the allows check (the test reads a `!Ref X` value as "Ref:X"): the account of the resource
    // (S3), the boundary named on a role write and the service a role is passed to.
    const REQUEST = { "aws:ResourceAccount": "Ref:AWS::AccountId", "iam:PermissionsBoundary": "Ref:BoundaryPolicy", "iam:PassedToService": "lambda.amazonaws.com" };
    const CLAUDE = { ...REQUEST, "aws:PrincipalArn": `arn:aws:iam::${ACCOUNT}:user/ssd-workshop-claude` };
    const DEPLOY = { ...REQUEST, "aws:PrincipalArn": `arn:aws:iam::${ACCOUNT}:role/ssd-workshop-deploy` };
    const ROLES = [BUILD_LAUNCHER_ROLE_ARN, `arn:aws:iam::${ACCOUNT}:role/${BUILD_LAUNCHER_FUNCTION_NAME}`];
    const FUNCTIONS = [
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${BUILD_LAUNCHER_FUNCTION_NAME}`,
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${BUILD_LAUNCHER_FUNCTION_NAME}:live`,
    ];
    const ASSET = `arn:aws:s3:::${ASSETS_BUCKET_NAME}/abc123.zip`;
    // Since 2.12 the build-task denies sit on ssd-workshop-session (the user's own policy, no principal condition).
    // Checked here against the deploy rights plus those denies: the worst case of a user that still held deploy rights.
    const BUILD_DENIES = ["NoBuildTasksForSessions", "NoBuildsClusterTasksForSessions", "NoBuildsClusterServicesForSessions"];
    const asClaude = [...deploy, ...statements(template, "SessionPolicy").filter((s) => BUILD_DENIES.includes(s.Sid ?? ""))];
    const ROLE_WRITES = [
      "iam:CreateRole", "iam:PassRole", "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:AttachRolePolicy",
      "iam:DeleteRolePolicy", "iam:DetachRolePolicy", "iam:UpdateRole", "iam:TagRole", "iam:DeleteRole",
    ];
    const FUNCTION_WRITES = [
      "lambda:CreateFunction", "lambda:UpdateFunctionCode", "lambda:UpdateFunctionConfiguration", "lambda:PublishVersion",
      "lambda:CreateAlias", "lambda:UpdateAlias", "lambda:DeleteFunction",
    ];

    it("denies the Claude user creating, passing or changing the launcher's role (both ARN forms)", () => {
      for (const role of ROLES) {
        for (const action of ROLE_WRITES) expect(allowedBy(deploy, action, role, CLAUDE), `${action} ${role}`).toBe(false);
        expect(allowedBy(deploy, "iam:GetRole", role, CLAUDE)).toBe(true);
      }
    });

    it("denies the Claude user changing or invoking the launcher's function, but not reading it", () => {
      for (const fn of FUNCTIONS) {
        for (const action of FUNCTION_WRITES) expect(allowedBy(deploy, action, fn, CLAUDE), `${action} ${fn}`).toBe(false);
      }
      expect(allowedBy(deploy, "lambda:GetFunction", FUNCTIONS[0] ?? "", CLAUDE)).toBe(true);
      // Invoking runs the key holder's code on input a session chose: denied too.
      expect(allowedBy(deploy, "lambda:InvokeFunction", FUNCTIONS[0] ?? "", CLAUDE)).toBe(false);
    });

    it("denies the Claude user writing deploy assets or the assets bucket's settings (a planted asset would become the launcher's code)", () => {
      for (const action of ["s3:PutObject", "s3:DeleteObject"]) expect(allowedBy(deploy, action, ASSET, CLAUDE), action).toBe(false);
      expect(allowedBy(deploy, "s3:GetObject", ASSET, CLAUDE)).toBe(true);
      for (const action of ["s3:PutBucketPolicy", "s3:DeleteBucketPolicy", "s3:PutBucketPublicAccessBlock", "s3:PutBucketOwnershipControls", "s3:PutBucketVersioning"]) {
        expect(allowedBy(deploy, action, `arn:aws:s3:::${ASSETS_BUCKET_NAME}`, CLAUDE), action).toBe(false);
      }
    });

    it("denies every workload role writing deploy assets (a role a session creates could plant one otherwise)", () => {
      const role = { ...REQUEST, "aws:PrincipalArn": WORKLOAD_ROLE };
      for (const action of ["s3:PutObject", "s3:DeleteObject", "s3:PutObjectAcl"]) expect(allowedBy(boundary, action, ASSET, role), action).toBe(false);
      expect(allowedBy(boundary, "s3:GetObject", ASSET, role)).toBe(true);
      // Nor its settings (a bucket policy could open object writes to anyone).
      const bucket = `arn:aws:s3:::${ASSETS_BUCKET_NAME}`;
      for (const action of ["s3:PutBucketPolicy", "s3:DeleteBucketPolicy", "s3:PutBucketPublicAccessBlock", "s3:PutBucketOwnershipControls", "s3:PutBucketVersioning", "s3:PutLifecycleConfiguration", "s3:DeleteBucket"]) {
        expect(allowedBy(boundary, action, bucket, role), action).toBe(false);
      }
      for (const action of ["s3:GetBucketLocation", "s3:ListBucket"]) expect(allowedBy(boundary, action, bucket, role), action).toBe(true);
      expect(allowedBy(boundary, "s3:PutObject", `arn:aws:s3:::ssd-workshop-apps-${ACCOUNT}/apps/x/index.html`, role)).toBe(true);
    });

    it("names exactly the launcher's role from config (both forms)", () => {
      const deny = deploy.find((s) => s.Sid === "NoLauncherForSessions");
      const resources = list(deny?.Resource).map(live);
      for (const role of ROLES) expect(resources).toContain(role);
      expect(ROLES[0]).toBe(BUILD_LAUNCHER_ROLE_ARN);
    });

    it("denies the Claude user sending to, reading from, changing, purging or deleting the builds queues (Franck, 2026-11-24, ticket 2.9)", () => {
      const queues = [BUILD_QUEUE_NAME, BUILD_DLQ_NAME, BUILD_CHECK_QUEUE_NAME].map((name) => `arn:aws:sqs:${REGION}:${ACCOUNT}:${name}`);
      for (const queue of queues) {
        for (const action of ["sqs:SendMessage", "sqs:SetQueueAttributes", "sqs:PurgeQueue", "sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:DeleteQueue"]) {
          expect(allowedBy(deploy, action, queue, CLAUDE), `${action} ${queue}`).toBe(false);
          // Deploys from main still manage them.
          expect(allowedBy(deploy, action, queue, DEPLOY), `${action} ${queue}`).toBe(true);
        }
        expect(allowedBy(deploy, "sqs:GetQueueAttributes", queue, CLAUDE), queue).toBe(true);
      }
      // Other workshop queues stay open to sessions (the AI queue).
      expect(allowedBy(deploy, "sqs:SendMessage", `arn:aws:sqs:${REGION}:${ACCOUNT}:ssd-workshop-ai-messages`, CLAUDE)).toBe(true);
      const deny = deploy.find((s) => s.Sid === "NoBuildQueueForSessions");
      expect(deny?.Effect).toBe("Deny");
    });

    // Ticket 2.9 try 2, access review HIGH 1 (Franck's yes, 2026-11-24): a session could read a running build's token from
    // its task (DescribeTasks shows the override), push with it, write pushedCommit and send a deploy message.
    const BUILD_TASK = `${ECS_ARN}:task/${BUILDS_CLUSTER_NAME}/0123456789abcdef0123456789abcdef`;
    const BUILDER_DEFINITION = `${ECS_ARN}:task-definition/${BUILDER_TASK_FAMILY}:7`;
    const DEPLOY_QUEUES = [DEPLOY_QUEUE_NAME, DEPLOY_DLQ_NAME].map((name) => `arn:aws:sqs:${REGION}:${ACCOUNT}:${name}`);

    it("denies the Claude user reading, starting or stopping build tasks (the token is in the task's override)", () => {
      // ExecuteCommand too: a shell in the task would show its environment (the launcher never enables it; belt and braces).
      for (const action of ["ecs:DescribeTasks", "ecs:StopTask", "ecs:ExecuteCommand"]) {
        expect(allowedBy(asClaude, action, BUILD_TASK, CLAUDE), action).toBe(false);
        expect(allowedBy(deploy, action, BUILD_TASK, DEPLOY), action).toBe(true);
        // Without the deny a session could (ecs:* on task/ssd-workshop-*/*).
        expect(allowedBy(asClaude.filter((s) => s.Sid !== "NoBuildTasksForSessions"), action, BUILD_TASK, CLAUDE), action).toBe(true);
      }
      const run = { ...CLAUDE, "ecs:cluster": WORKSHOP_CLUSTER };
      expect(allowedBy(asClaude, "ecs:RunTask", BUILDER_DEFINITION, run)).toBe(false);
      expect(allowedBy(deploy, "ecs:RunTask", BUILDER_DEFINITION, { ...run, "aws:PrincipalArn": DEPLOY["aws:PrincipalArn"] })).toBe(true);
      // Tasks of other workshop clusters (none yet) stay readable.
      expect(allowedBy(asClaude, "ecs:DescribeTasks", `${ECS_ARN}:task/ssd-workshop-apps/0123`, CLAUDE)).toBe(true);
    });

    it("denies the Claude user sending to the deploy queue (a deploy message publishes pushedCommit)", () => {
      for (const queue of DEPLOY_QUEUES) {
        expect(allowedBy(deploy, "sqs:SendMessage", queue, CLAUDE), queue).toBe(false);
        expect(allowedBy(deploy, "sqs:SendMessage", queue, DEPLOY), queue).toBe(true);
        expect(allowedBy(deploy, "sqs:GetQueueAttributes", queue, CLAUDE), queue).toBe(true);
      }
    });

    // Ticket 2.9 try 3 (access review LOW 2 and 3): no condition key names a mapping's queue (Service Authorization
    // Reference, lambda.json, read 2026-11-24: CreateEventSourceMapping carries only tags and lambda:FunctionArn), and
    // a call by mapping UUID may carry no function ARN: sessions get no mapping writes at all.
    it("denies the Claude user adding, changing or removing any event source mapping, with or without a function ARN", () => {
      const mapping = `arn:aws:lambda:${REGION}:${ACCOUNT}:event-source-mapping:0123-4567`;
      const own = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:ssd-workshop-session-own`;
      for (const action of ["lambda:CreateEventSourceMapping", "lambda:UpdateEventSourceMapping", "lambda:DeleteEventSourceMapping"]) {
        const resource = action === "lambda:CreateEventSourceMapping" ? "*" : mapping;
        for (const fn of [...FUNCTIONS, own, `arn:aws:lambda:${REGION}:${ACCOUNT}:function:ssd-workshop-apps-deployer`]) {
          expect(allowedBy(deploy, action, resource, { ...CLAUDE, "lambda:FunctionArn": fn }), `${action} ${fn}`).toBe(false);
          // Deploys from main still manage mappings.
          expect(allowedBy(deploy, action, resource, { ...DEPLOY, "lambda:FunctionArn": fn }), `${action} ${fn}`).toBe(true);
          // Without the deny a session could (WorkshopEventSourceMappings).
          expect(allowedBy(deploy.filter((s) => s.Sid !== "NoEventSourcesForSessions"), action, resource, { ...CLAUDE, "lambda:FunctionArn": fn }), `${action} ${fn}`).toBe(true);
        }
        // A deny that needed lambda:FunctionArn would not apply to a call without it; this one does not need it.
        expect(statementApplies(deploy.find((s) => s.Sid === "NoEventSourcesForSessions") as Statement, action, resource, CLAUDE), action).toBe(true);
      }
      expect(allowedBy(deploy, "lambda:GetEventSourceMapping", mapping, { ...CLAUDE, "lambda:FunctionArn": FUNCTIONS[0] ?? "" })).toBe(true);
    });

    // Rollback after 2.9: CloudFormation reads a mapping by UUID before deleting it, and Lambda checked
    // GetEventSourceMapping on Resource "*" without lambda:FunctionArn (denied live). Reads go through on "*";
    // changes by UUID only on mappings tagged for the workshop, and still never for sessions.
    it("lets deploys read any mapping by UUID and change only workshop-tagged ones, without a function ARN", () => {
      const mapping = `arn:aws:lambda:${REGION}:${ACCOUNT}:event-source-mapping:0123-4567`;
      const TAGGED = { "aws:ResourceTag/project": "ssd-workshop" };
      expect(allowedBy(deploy, "lambda:GetEventSourceMapping", "*", DEPLOY)).toBe(true);
      for (const action of ["lambda:DeleteEventSourceMapping", "lambda:UpdateEventSourceMapping"]) {
        expect(allowedBy(deploy, action, mapping, { ...DEPLOY, ...TAGGED }), action).toBe(true);
        expect(allowedBy(deploy, action, mapping, DEPLOY), `${action} untagged`).toBe(false);
        expect(allowedBy(deploy, action, mapping, { ...DEPLOY, "aws:ResourceTag/project": "letters" }), `${action} other project`).toBe(false);
        expect(allowedBy(deploy, action, mapping, { ...CLAUDE, ...TAGGED }), `${action} session`).toBe(false);
      }
    });

    // Ticket 2.9 try 3 (access review HIGH): roles the boundary's denies let through by name, and the apps deployer
    // (the apps bucket's only writer), cannot be borrowed by a session: no PassRole to its own task or function, no
    // change to their policies or trust, and no change to the code that runs as them.
    const role = (name: string, withPath = true) => `arn:aws:iam::${ACCOUNT}:role${withPath ? IAM_PATH : "/"}${name}`;
    const EXCEPTION_ROLES = [BUILDER_TASK_ROLE_NAME, BUILDER_EXECUTION_ROLE_NAME, AI_WORKER_FUNCTION_NAME, BUILD_CHECK_SCHEDULER_ROLE_NAME, DEPLOYER_FUNCTION_NAME];
    const PASSES = ["lambda.amazonaws.com", "ecs-tasks.amazonaws.com", "scheduler.amazonaws.com"];

    // The deny names each role with its path (IAM rejects role*/<name> in a Resource); the path-less form has no
    // allow at all, since sessions create, pass and change roles only under role/ssd-workshop/.
    it("denies the Claude user passing, changing or deleting the exception roles (both ARN forms), but not reading them", () => {
      for (const name of EXCEPTION_ROLES) {
        for (const arn of [role(name), role(name, false)]) {
          for (const action of ROLE_WRITES) expect(allowedBy(deploy, action, arn, CLAUDE), `${action} ${arn}`).toBe(false);
          for (const service of PASSES) {
            expect(allowedBy(deploy, "iam:PassRole", arn, { ...CLAUDE, "iam:PassedToService": service }), `PassRole ${arn} ${service}`).toBe(false);
          }
          expect(allowedBy(deploy, "iam:GetRole", arn, CLAUDE), arn).toBe(true);
        }
        // Reads of the real role (with its path) stay allowed.
        for (const action of ["iam:GetRolePolicy", "iam:ListRolePolicies", "iam:ListAttachedRolePolicies"]) {
          expect(allowedBy(deploy, action, role(name), CLAUDE), `${action} ${name}`).toBe(true);
        }
        // Deploys from main still create, pass and change them.
        for (const action of ["iam:CreateRole", "iam:PassRole", "iam:PutRolePolicy", "iam:UpdateAssumeRolePolicy"]) {
          expect(allowedBy(deploy, action, role(name), DEPLOY), `${action} ${name}`).toBe(true);
        }
        // Without the new resources a session could pass them.
        const old = deploy.map((s) => (s.Sid === "NoLauncherForSessions" ? { ...s, Resource: list(s.Resource).filter((r) => live(r) !== role(name)) } : s));
        expect(allowedBy(old, "iam:PassRole", role(name), CLAUDE), name).toBe(true);
      }
      // Other workshop roles (one a session creates for its own function) stay passable.
      for (const other of [role("ssd-workshop-session-own"), role(`x-${BUILDER_TASK_ROLE_NAME}`), role(`${BUILDER_TASK_ROLE_NAME}-task`)]) {
        expect(allowedBy(deploy, "iam:PassRole", other, CLAUDE), other).toBe(true);
      }
    });

    it("denies the Claude user changing or invoking the AI worker's and the deployer's code, but not reading it", () => {
      for (const name of [AI_WORKER_FUNCTION_NAME, DEPLOYER_FUNCTION_NAME]) {
        const fns = [`arn:aws:lambda:${REGION}:${ACCOUNT}:function:${name}`, `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${name}:live`];
        for (const fn of fns) {
          for (const action of [...FUNCTION_WRITES, "lambda:InvokeFunction", "lambda:AddPermission", "lambda:PutFunctionConcurrency"]) {
            expect(allowedBy(deploy, action, fn, CLAUDE), `${action} ${fn}`).toBe(false);
          }
          for (const action of ["lambda:GetFunction", "lambda:GetFunctionConfiguration", "lambda:ListVersionsByFunction"]) {
            expect(allowedBy(deploy, action, fn, CLAUDE), `${action} ${fn}`).toBe(true);
          }
        }
        for (const action of ["lambda:CreateFunction", "lambda:UpdateFunctionCode"]) expect(allowedBy(deploy, action, fns[0] ?? "", DEPLOY), `${action} ${name}`).toBe(true);
      }
      // A session's own workshop function is untouched.
      expect(allowedBy(deploy, "lambda:UpdateFunctionCode", `arn:aws:lambda:${REGION}:${ACCOUNT}:function:ssd-workshop-session-own`, CLAUDE)).toBe(true);
    });

    it("names the exception roles and functions of infra/lib/config.ts", () => {
      const resources = list(deploy.find((s) => s.Sid === "NoLauncherForSessions")?.Resource).map(live);
      for (const name of EXCEPTION_ROLES) expect(resources).toContain(role(name));
      for (const r of resources) expect(r, r).not.toContain("role*/");
      for (const name of [AI_WORKER_FUNCTION_NAME, DEPLOYER_FUNCTION_NAME]) {
        expect(resources).toContain(`arn:aws:lambda:*:${ACCOUNT}:function:${name}`);
        expect(resources).toContain(`arn:aws:lambda:*:${ACCOUNT}:function:${name}:*`);
      }
      // The builder's roles and the scheduler role of config.ts are the ones the builds stack creates (app.test.ts).
      expect([BUILDER_TASK_ROLE_NAME, BUILDER_EXECUTION_ROLE_NAME, BUILD_CHECK_SCHEDULER_ROLE_NAME, DEPLOYER_FUNCTION_NAME]).toEqual([
        "ssd-workshop-builder", "ssd-workshop-builder-execution", "ssd-workshop-builds-check-scheduler", "ssd-workshop-apps-deployer",
      ]);
    });

    it("denies the Claude user creating, changing or deleting the stuck-build check's schedule (any group)", () => {
      const schedule = (group: string, name = BUILD_CHECK_SCHEDULE_NAME) => `arn:aws:scheduler:${REGION}:${ACCOUNT}:schedule/${group}/${name}`;
      for (const action of ["scheduler:CreateSchedule", "scheduler:UpdateSchedule", "scheduler:DeleteSchedule"]) {
        for (const target of [schedule("default"), schedule("ssd-workshop-x")]) {
          expect(allowedBy(deploy, action, target, CLAUDE), `${action} ${target}`).toBe(false);
          expect(allowedBy(deploy.filter((s) => s.Sid !== "NoBuildCheckScheduleForSessions"), action, target, CLAUDE), `${action} ${target}`).toBe(true);
        }
        expect(allowedBy(deploy, action, schedule("default"), DEPLOY), action).toBe(true);
        expect(allowedBy(deploy, action, schedule("default", "ssd-workshop-other"), CLAUDE), action).toBe(true);
      }
      expect(allowedBy(deploy, "scheduler:GetSchedule", schedule("default"), CLAUDE)).toBe(true);
    });

    it("denies the Claude user running any task on the builds cluster, whatever its task definition", () => {
      const own = `${ECS_ARN}:task-definition/ssd-workshop-session-own:1`;
      expect(allowedBy(asClaude, "ecs:RunTask", own, { ...CLAUDE, "ecs:cluster": WORKSHOP_CLUSTER })).toBe(false);
      expect(allowedBy(asClaude.filter((s) => s.Sid !== "NoBuildsClusterTasksForSessions"), "ecs:RunTask", own, { ...CLAUDE, "ecs:cluster": WORKSHOP_CLUSTER })).toBe(true);
      expect(allowedBy(deploy, "ecs:RunTask", own, { ...DEPLOY, "ecs:cluster": WORKSHOP_CLUSTER })).toBe(true);
      expect(allowedBy(asClaude, "ecs:RunTask", own, { ...CLAUDE, "ecs:cluster": `${ECS_ARN}:cluster/ssd-workshop-other` })).toBe(true);
    });

    it("denies the Claude user creating or updating a service or task set on the builds cluster (access review)", () => {
      const service = (cluster: string) => `${ECS_ARN}:service/${cluster}/ssd-workshop-session-own`;
      const taskSet = (cluster: string) => `${ECS_ARN}:task-set/${cluster}/ssd-workshop-session-own/ecs-svc-0123`;
      const withoutDeny = asClaude.filter((s) => s.Sid !== "NoBuildsClusterServicesForSessions");
      for (const action of ["ecs:CreateService", "ecs:UpdateService"]) {
        expect(allowedBy(asClaude, action, service("ssd-workshop-builds"), CLAUDE), action).toBe(false);
        expect(allowedBy(withoutDeny, action, service("ssd-workshop-builds"), CLAUDE), action).toBe(true);
        expect(allowedBy(deploy, action, service("ssd-workshop-builds"), DEPLOY), action).toBe(true);
        expect(allowedBy(asClaude, action, service("ssd-workshop-other"), CLAUDE), action).toBe(true);
      }
      // No deploy policy grants task sets today; the deny keeps the builds cluster's closed if one ever does.
      expect(allowedBy(asClaude, "ecs:CreateTaskSet", taskSet("ssd-workshop-builds"), CLAUDE)).toBe(false);
      const deny = asClaude.find((s) => s.Sid === "NoBuildsClusterServicesForSessions");
      expect(deny && statementApplies(deny, "ecs:CreateTaskSet", taskSet("ssd-workshop-builds"), CLAUDE)).toBe(true);
      expect(deny && statementApplies(deny, "ecs:CreateTaskSet", taskSet("ssd-workshop-other"), CLAUDE)).toBe(false);
      // The deny reaches only the user: it sits on ssd-workshop-session, which no deploy policy is.
      expect(deploy.some((s) => s.Sid === "NoBuildsClusterServicesForSessions")).toBe(false);
    });

    it("leaves the deploy role able to create, pass and update the launcher and upload assets (2.9 deploys it)", () => {
      for (const action of ["iam:CreateRole", "iam:PassRole", "iam:PutRolePolicy"]) expect(allowedBy(deploy, action, BUILD_LAUNCHER_ROLE_ARN, DEPLOY), action).toBe(true);
      for (const action of ["lambda:CreateFunction", "lambda:UpdateFunctionCode"]) expect(allowedBy(deploy, action, FUNCTIONS[0] ?? "", DEPLOY), action).toBe(true);
      expect(allowedBy(deploy, "s3:PutObject", ASSET, DEPLOY)).toBe(true);
    });
  });

  describe("workload roles reach build tasks and the build and deploy queues only in their own role (ticket 2.9 try 2, access review MEDIUM 4)", () => {
    const role = (name: string, withPath = true) => `arn:aws:iam::${ACCOUNT}:role${withPath ? IAM_PATH : "/"}${name}`;
    const BUILD_TASK = `${ECS_ARN}:task/${BUILDS_CLUSTER_NAME}/0123456789abcdef0123456789abcdef`;
    const queue = (name: string) => `arn:aws:sqs:${REGION}:${ACCOUNT}:${name}`;
    // A role a session could create: the path and a name that ends like an allowed one.
    const LOOKALIKES = [WORKLOAD_ROLE, role(`x-${BUILDER_TASK_ROLE_NAME}`), role(`${BUILDER_TASK_ROLE_NAME}x`), role(BUILDER_EXECUTION_ROLE_NAME), role(`x-${BUILD_LAUNCHER_FUNCTION_NAME}`)];

    it("lets only the launcher read or stop build tasks (with or without its path)", () => {
      for (const action of ["ecs:DescribeTasks", "ecs:StopTask"]) {
        for (const ok of [role(BUILD_LAUNCHER_FUNCTION_NAME), role(BUILD_LAUNCHER_FUNCTION_NAME, false)]) {
          expect(allowedBy(boundary, action, BUILD_TASK, { "aws:PrincipalArn": ok }), `${action} ${ok}`).toBe(true);
        }
        for (const other of [...LOOKALIKES, role(BUILDER_TASK_ROLE_NAME), role(AI_WORKER_FUNCTION_NAME)]) {
          expect(allowedBy(boundary, action, BUILD_TASK, { "aws:PrincipalArn": other }), `${action} ${other}`).toBe(false);
        }
        // Ticket 3.32: the launcher-only rule is the Allow's own condition; without it any workload role could.
        expect(allowsAction(boundary, action), action).toEqual(["WatchBuildsLauncherOnly"]);
        const loose = boundary.map((s) => (s.Sid === "WatchBuildsLauncherOnly" ? (Object.fromEntries(Object.entries(s).filter(([k]) => k !== "Condition")) as Statement) : s));
        expect(allowedBy(loose, action, BUILD_TASK, { "aws:PrincipalArn": WORKLOAD_ROLE }), action).toBe(true);
      }
    });

    it("lets only the builder's task role send to the deploy queue", () => {
      for (const target of [queue(DEPLOY_QUEUE_NAME), queue(DEPLOY_DLQ_NAME)]) {
        for (const ok of [role(BUILDER_TASK_ROLE_NAME), role(BUILDER_TASK_ROLE_NAME, false)]) {
          expect(allowedBy(boundary, "sqs:SendMessage", target, { "aws:PrincipalArn": ok }), ok).toBe(true);
        }
        for (const other of [...LOOKALIKES, role(BUILD_LAUNCHER_FUNCTION_NAME), role(AI_WORKER_FUNCTION_NAME)]) {
          expect(allowedBy(boundary, "sqs:SendMessage", target, { "aws:PrincipalArn": other }), other).toBe(false);
        }
      }
      expect(allowedBy(boundary.filter((s) => s.Sid !== "DeploysFromTheBuilderOnly"), "sqs:SendMessage", queue(DEPLOY_QUEUE_NAME), { "aws:PrincipalArn": WORKLOAD_ROLE })).toBe(true);
    });

    it("lets only the AI worker and the check's scheduler role send to the builds queues", () => {
      for (const target of [queue(BUILD_QUEUE_NAME), queue(BUILD_DLQ_NAME), queue(BUILD_CHECK_QUEUE_NAME)]) {
        for (const ok of [AI_WORKER_FUNCTION_NAME, BUILD_CHECK_SCHEDULER_ROLE_NAME].flatMap((name) => [role(name), role(name, false)])) {
          expect(allowedBy(boundary, "sqs:SendMessage", target, { "aws:PrincipalArn": ok }), ok).toBe(true);
        }
        for (const other of [...LOOKALIKES, role(BUILDER_TASK_ROLE_NAME), role(BUILD_LAUNCHER_FUNCTION_NAME)]) {
          expect(allowedBy(boundary, "sqs:SendMessage", target, { "aws:PrincipalArn": other }), other).toBe(false);
        }
      }
      // Other workshop queues are untouched (the AI queue's sender is the conversation function).
      expect(allowedBy(boundary, "sqs:SendMessage", queue("ssd-workshop-ai-messages"), { "aws:PrincipalArn": WORKLOAD_ROLE })).toBe(true);
    });

    it("names the roles of infra/lib/config.ts", () => {
      const names = (sid: string, op = "ArnNotLike") => condValues(boundary.find((s) => s.Sid === sid)?.Condition, op, "aws:PrincipalArn").map(live);
      const either = (name: string) => `arn:aws:iam::${ACCOUNT}:role*/${name}`;
      expect(names("WatchBuildsLauncherOnly", "ArnLike")).toEqual([either(BUILD_LAUNCHER_FUNCTION_NAME)]);
      expect(names("GitHubKeyForTheLauncherOnly", "ArnLike")).toEqual([either(BUILD_LAUNCHER_FUNCTION_NAME)]);
      expect(names("DeploysFromTheBuilderOnly")).toEqual([either(BUILDER_TASK_ROLE_NAME)]);
      expect(names("BuildsFromTheirSendersOnly")).toEqual([either(AI_WORKER_FUNCTION_NAME), either(BUILD_CHECK_SCHEDULER_ROLE_NAME)]);
    });

  });
});

// Ticket 2.9 follow-up: the deploy workflow logs in to ECR Public before building the builder image (anonymous pulls
// from GitHub's runners got 429). Actions and condition key from the Service Authorization Reference
// (servicereference.us-east-1.amazonaws.com/v1/ecr-public/ecr-public.json and sts.json, read 2026-11-24): neither action
// takes a resource. The bearer token has no sts:AWSServiceName condition: with one, the live login was denied.
describe("access stack: ECR Public login for the deploy workflow (ticket 2.9 follow-up)", () => {
  const deploy = deployStatements(template);
  const boundary = boundaryStatements(template);
  const DEPLOY_ROLE = { "aws:PrincipalArn": `arn:aws:iam::${ACCOUNT}:role/ssd-workshop-deploy` };
  const ECR_PUBLIC = { "sts:AWSServiceName": "ecr-public.amazonaws.com" };

  it("lets the deploy principals get an ECR Public login token and its bearer token", () => {
    expect(allowedBy(deploy, "ecr-public:GetAuthorizationToken", "*", DEPLOY_ROLE)).toBe(true);
    expect(allowedBy(deploy, "sts:GetServiceBearerToken", "*", { ...DEPLOY_ROLE, ...ECR_PUBLIC })).toBe(true);
  });

  it("grants the bearer token without a service condition (the live login carried none that matched) and nothing else in ECR Public", () => {
    expect(allowedBy(deploy, "sts:GetServiceBearerToken", "*", DEPLOY_ROLE)).toBe(true);
    for (const action of ["ecr-public:PutImage", "ecr-public:CreateRepository", "ecr-public:InitiateLayerUpload"]) {
      expect(allowedBy(deploy, action, `arn:aws:ecr-public::${ACCOUNT}:repository/ssd-workshop-x`, DEPLOY_ROLE), action).toBe(false);
    }
  });

  it("puts both in the -deploy-ec2 policy (the deploy role's only, since 2.12) and not in the boundary", () => {
    const sids = statements(template, "DeployPolicyEc2").map((s) => s.Sid);
    expect(sids).toContain("EcrPublicLogin");
    expect(sids).toContain("EcrPublicBearerToken");
    for (const action of ["ecr-public:GetAuthorizationToken", "sts:GetServiceBearerToken"]) {
      expect(boundary.some((s) => s.Effect === "Allow" && list(s.Action).some((p) => matches(p, action))), action).toBe(false);
    }
    expect(JSON.stringify(template.Resources.DeployRole?.Properties.ManagedPolicyArns)).toContain("DeployPolicyEc2");
    expect(JSON.stringify(template.Resources.ClaudeUser?.Properties.ManagedPolicyArns)).not.toContain("DeployPolicyEc2");
  });
});

describe("ticket 3.21: Amazon Transcribe for the AI tasks", () => {
  const deploy = deployStatements(template);
  const boundary = boundaryStatements(template);
  const claude = [...statements(template, "DeployPolicyRead"), ...statements(template, "SessionPolicy")];
  const TRANSCRIBE = ["transcribe:StartTranscriptionJob", "transcribe:GetTranscriptionJob", "transcribe:DeleteTranscriptionJob"];
  const JOB = `arn:aws:transcribe:${REGION}:${ACCOUNT}:transcription-job/ssd-workshop-app-ai-ada-42-AbCdEfGhIjKlMnOpQrStUv`;
  // The test reads a `!Ref X` value as "Ref:X" (see the launcher tests above).
  const AI = { "aws:PrincipalArn": APP_AI_ROLE_ARN, "aws:RequestedRegion": REGION, "aws:ResourceAccount": "Ref:AWS::AccountId" };

  it("WHEN the access stack is checked THEN the boundary allows the AI function's role only StartTranscriptionJob, GetTranscriptionJob and DeleteTranscriptionJob, in eu-central-1 only", () => {
    expect(APP_AI_ROLE_ARN).toBe(`arn:aws:iam::${ACCOUNT}:role${IAM_PATH}${APP_AI_FUNCTION_NAME}`);
    for (const action of TRANSCRIBE) {
      expect(allowedBy(boundary, action, action.endsWith("StartTranscriptionJob") ? "*" : JOB, AI), action).toBe(true);
      expect(allowedBy(boundary, action, JOB, { ...AI, "aws:RequestedRegion": "us-east-1" }), `${action} us-east-1`).toBe(false);
      expect(allowedBy(boundary, action, JOB, { ...AI, "aws:RequestedRegion": "eu-west-1" }), `${action} eu-west-1`).toBe(false);
    }
    for (const action of [
      "transcribe:StartMedicalTranscriptionJob",
      "transcribe:ListTranscriptionJobs",
      "transcribe:StartStreamTranscription",
      "transcribe:CreateVocabulary",
      "transcribe:StartCallAnalyticsJob",
      "transcribe:TagResource",
    ]) {
      expect(allowedBy(boundary, action, "*", AI), action).toBe(false);
    }
    const transcribeStatements = boundary.filter((st) => JSON.stringify(st).includes("transcribe:"));
    expect(transcribeStatements.map((st) => st.Sid)).toEqual(["Transcribe"]);
    expect(list(transcribeStatements[0]?.Action)).toEqual(TRANSCRIBE);
  });

  it("WHEN the access stack is checked THEN the boundary lets the role read the media bucket and write its transcripts/ prefix (S3 on ssd-workshop-* in this account)", () => {
    expect(allowedBy(boundary, "s3:GetObject", `arn:aws:s3:::${APP_MEDIA_BUCKET_NAME}/app-media/ada-42/x`, AI)).toBe(true);
    expect(allowedBy(boundary, "s3:PutObject", `arn:aws:s3:::${APP_MEDIA_BUCKET_NAME}/transcripts/ada-42/x.json`, AI)).toBe(true);
    expect(allowedBy(boundary, "s3:PutObject", "arn:aws:s3:::someone-elses-bucket/transcripts/x.json", AI)).toBe(false);
  });

  it("the deploy policies grant no Transcribe action (CloudFormation creates no Transcribe resource) and the Claude user none either", () => {
    for (const action of [...TRANSCRIBE, "transcribe:ListTranscriptionJobs"]) {
      expect(allowedBy(deploy, action, "*", { "aws:RequestedRegion": REGION }), action).toBe(false);
      expect(allowedBy(deploy, action, JOB, { "aws:RequestedRegion": REGION }), action).toBe(false);
      expect(allowedBy(claude, action, JOB, { "aws:PrincipalArn": `arn:aws:iam::${ACCOUNT}:user/ssd-workshop-claude`, "aws:RequestedRegion": REGION }), action).toBe(false);
    }
  });

  it("the boundary's launcher-only key read (role*/ form, compacted for room) still lets only the launcher through, look-alikes refused", () => {
    const read = "secretsmanager:GetSecretValue";
    const SECRET = `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:ssd-workshop-github-app-key-AbCdEf`;
    for (const role of [BUILD_LAUNCHER_ROLE_ARN, `arn:aws:iam::${ACCOUNT}:role/${BUILD_LAUNCHER_FUNCTION_NAME}`]) {
      expect(allowedBy(boundary, read, SECRET, { "aws:PrincipalArn": role }), role).toBe(true);
    }
    for (const name of [`x-${BUILD_LAUNCHER_FUNCTION_NAME}`, `${BUILD_LAUNCHER_FUNCTION_NAME}x`, `${BUILD_LAUNCHER_FUNCTION_NAME}-execution`, APP_AI_FUNCTION_NAME]) {
      for (const role of [`arn:aws:iam::${ACCOUNT}:role/ssd-workshop/${name}`, `arn:aws:iam::${ACCOUNT}:role/${name}`]) {
        expect(allowedBy(boundary, read, SECRET, { "aws:PrincipalArn": role }), role).toBe(false);
      }
    }
  });

  it("drops ses:SendRawEmail from the boundary (no platform code sends raw email); SendEmail stays as it was", () => {
    const ctx = { "ses:FromAddress": "ssd-workshop@rankly.games" };
    const identity = `arn:aws:ses:${REGION}:${ACCOUNT}:identity/ssd-workshop@rankly.games`;
    expect(allowedBy(boundary, "ses:SendEmail", identity, ctx)).toBe(true);
    expect(allowedBy(boundary, "ses:SendRawEmail", identity, ctx)).toBe(false);
  });
});

describe("ticket 3.31: apps' secrets in SSM (criterion 1: no role but the secrets function writes, none reads)", () => {
  const deploy = deployStatements(template);
  const boundary = boundaryStatements(template);
  const claude = [...statements(template, "DeployPolicyRead"), ...statements(template, "SessionPolicy")];
  const parameter = (path: string) => `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter${path}`;
  const SECRET = parameter(`${APP_SECRETS_PARAMETER_PATH}ada/WEATHER_KEY`);
  const READS = ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParameterHistory", "ssm:GetParametersByPath"];
  // GetParametersByPath on a parent path returns every parameter below it: each parent of a secret is a read of it.
  const PARENTS = [parameter("/ssd-workshop/apps/ada"), parameter("/ssd-workshop/apps"), parameter("/ssd-workshop/apps/"), parameter("/ssd-workshop"), parameter("/ssd-workshop/"), parameter("/")];
  const role = (name: string, path = IAM_PATH) => `arn:aws:iam::${ACCOUNT}:role${path}${name}`;
  const SECRETS_ROLE = role(SECRETS_FUNCTION_NAME);
  const WORKLOAD_ROLES = [
    SECRETS_ROLE,
    APP_AI_ROLE_ARN,
    BUILD_LAUNCHER_ROLE_ARN,
    role(BUILDER_TASK_ROLE_NAME),
    role(AI_WORKER_FUNCTION_NAME),
    role(DEPLOYER_FUNCTION_NAME),
    role("ssd-workshop-api-conversation"),
    // Ticket 3.32's app server roles read only through their ssd-workshop-app tag (next describe): untagged, nothing.
    role(`${APP_SERVER_ROLE_PREFIX}ada`),
    role(`${APP_SERVER_ROLE_PREFIX}ada`, "/"),
  ];
  const CLAUDE = { "aws:PrincipalArn": `arn:aws:iam::${ACCOUNT}:user/ssd-workshop-claude` };

  it("WHEN any workload role reads an app's secret, or a parent path of it, THEN the boundary refuses it", () => {
    expect(APP_SECRETS_PARAMETER_PATH).toBe("/ssd-workshop/apps/");
    for (const principal of WORKLOAD_ROLES) {
      for (const action of READS) {
        for (const resource of [SECRET, ...PARENTS]) {
          expect(allowedBy(boundary, action, resource, { "aws:PrincipalArn": principal }), `${principal} ${action} ${resource}`).toBe(false);
        }
      }
      // No other parameter read is in the boundary, so a new one needs its own reviewed statement.
      expect(allowedBy(boundary, "ssm:GetParameter", parameter("/ssd-workshop/alert-email"), { "aws:PrincipalArn": principal })).toBe(false);
    }
    // Ticket 3.32: the one read, GetParameters, only below the caller's own ssd-workshop-app tag (ticket 3.32's describe).
    expect(READS.flatMap((r) => allowsAction(boundary, r))).toEqual(["AppServerSecrets"]);
  });

  it("WHEN the secrets function saves or removes a secret THEN the boundary lets it, under /ssd-workshop/apps/ only, and grants no KMS right", () => {
    for (const action of ["ssm:PutParameter", "ssm:DeleteParameter"]) {
      expect(allowedBy(boundary, action, SECRET, { "aws:PrincipalArn": SECRETS_ROLE }), action).toBe(true);
      for (const other of [parameter("/ssd-workshop/alert-email"), parameter("/ssd-workshop/apps"), parameter("/other-project/key"), `arn:aws:ssm:us-east-1:${ACCOUNT}:parameter/ssd-workshop/apps/ada/K`]) {
        expect(allowedBy(boundary, action, other, { "aws:PrincipalArn": SECRETS_ROLE }), `${action} ${other}`).toBe(false);
      }
    }
    for (const action of ["ssm:DescribeParameters", "ssm:LabelParameterVersion", "ssm:PutResourcePolicy", "ssm:AddTagsToResource"]) {
      expect(allowedBy(boundary, action, SECRET, { "aws:PrincipalArn": SECRETS_ROLE }), action).toBe(false);
      expect(allowedBy(boundary, action, "*", { "aws:PrincipalArn": SECRETS_ROLE }), action).toBe(false);
    }
    // aws/ssm (AWS-managed) is used through its own key policy (kms:ViaService ssm): nothing to add here.
    expect(JSON.stringify(boundary)).not.toContain("kms:");
  });

  it("WHEN the deploy role reads an app's secret or a parameter tree THEN it is denied; the alert address stays readable for CloudFormation", () => {
    for (const action of READS) {
      expect(allowedBy(deploy, action, SECRET), action).toBe(false);
      expect(deniedBy(deploy, action, SECRET), action).toBe(true);
    }
    for (const resource of PARENTS) expect(deniedBy(deploy, "ssm:GetParametersByPath", resource), resource).toBe(true);
    // {{resolve:ssm:/ssd-workshop/alert-email:1}} (ticket 3.13) is read with GetParameters.
    expect(allowedBy(deploy, "ssm:GetParameters", parameter("/ssd-workshop/alert-email"))).toBe(true);
    // Its deploy rights still create, update and delete the workshop's own parameters outside apps/.
    expect(allowedBy(deploy, "ssm:PutParameter", parameter("/ssd-workshop/alert-email"))).toBe(true);
  });

  it("WHEN the deploy role writes, deletes, labels or tags an app's secret THEN it is denied, whatever -deploy's ssm:* allows", () => {
    const WRITES = ["ssm:PutParameter", "ssm:DeleteParameter", "ssm:DeleteParameters", "ssm:LabelParameterVersion", "ssm:AddTagsToResource"];
    for (const action of WRITES) {
      for (const resource of [SECRET, parameter("/ssd-workshop/apps/bob/MAP_TOKEN"), `arn:aws:ssm:us-east-1:${ACCOUNT}:parameter/ssd-workshop/apps/ada/K`]) {
        expect(allowedBy(deploy, action, resource), `${action} ${resource}`).toBe(false);
        expect(deniedBy(deploy, action, resource), `${action} ${resource}`).toBe(true);
      }
      // The Claude user carries the same deny (and had no such Allow to begin with).
      expect(deniedBy(claude, action, SECRET, CLAUDE), action).toBe(true);
    }
    // Only apps/ is fenced off: the workshop's other parameters stay the deploy role's to manage.
    for (const action of WRITES) expect(allowedBy(deploy, action, parameter("/ssd-workshop/alert-email")), action).toBe(true);
  });

  it("WHEN the Claude user reads an app's secret, a parameter tree or any parameter THEN it is denied, twice over", () => {
    for (const action of READS) {
      for (const resource of [SECRET, ...PARENTS, parameter("/ssd-workshop/alert-email")]) {
        expect(allowedBy(claude, action, resource, CLAUDE), `${action} ${resource}`).toBe(false);
      }
      // The explicit deny holds even if a resource policy or a future Allow granted the read.
      expect(deniedBy([...claude, { Sid: "Loose", Effect: "Allow", Action: "*", Resource: "*" }], action, SECRET, CLAUDE), action).toBe(true);
    }
    for (const action of ["ssm:PutParameter", "ssm:DeleteParameter", "kms:Decrypt"]) expect(allowedBy(claude, action, SECRET, CLAUDE), action).toBe(false);
  });

  it("keeps the three denies in -deploy-read, which both the deploy role and the Claude user carry", () => {
    const read = statements(template, "DeployPolicyRead");
    expect(read.find((st) => st.Sid === "NoAppSecretReads")).toEqual({
      Sid: "NoAppSecretReads",
      Effect: "Deny",
      Action: "ssm:GetParameter*",
      Resource: { "Fn::Sub": "arn:aws:ssm:*:${AWS::AccountId}:parameter/ssd-workshop/apps/*" },
    });
    expect(read.find((st) => st.Sid === "NoParameterTreeReads")).toEqual({ Sid: "NoParameterTreeReads", Effect: "Deny", Action: "ssm:GetParametersByPath", Resource: "*" });
    expect(read.find((st) => st.Sid === "NoAppSecretWrites")).toEqual({
      Sid: "NoAppSecretWrites",
      Effect: "Deny",
      Action: ["ssm:PutParameter", "ssm:DeleteParameter*", "ssm:LabelParameterVersion", "ssm:AddTagsToResource"],
      Resource: { "Fn::Sub": "arn:aws:ssm:*:${AWS::AccountId}:parameter/ssd-workshop/apps/*" },
    });
  });
});

describe("ticket 3.32: apps' server code (criterion 1: an app's server code role reaches only its own secrets)", () => {
  const boundary = boundaryStatements(template);
  const deploy = deployStatements(template);
  const appServer = statements(template, "AppServerPolicy");
  const parameter = (path: string) => `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter${path}`;
  const role = (name: string, path = IAM_PATH) => `arn:aws:iam::${ACCOUNT}:role${path}${name}`;
  const fn = (name: string) => `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${name}`;
  const TAG = `aws:PrincipalTag/${APP_SERVER_APP_TAG}`;
  const ADA = { "aws:PrincipalArn": role(`${APP_SERVER_ROLE_PREFIX}ada`), [TAG]: "ada" };
  const DEPLOYER = { "aws:PrincipalArn": role(DEPLOYER_FUNCTION_NAME) };
  const BOUNDARY_ARN = `arn:aws:iam::${ACCOUNT}:policy/ssd-workshop-boundary`;
  // What the role may do: its boundary and its one policy, both must allow.
  const appCan = (action: string, resource: string, ctx: Ctx = ADA) => allowedBy(boundary, action, resource, ctx) && allowedBy(appServer, action, resource, ctx);

  it("WHEN an app's server code reads secrets THEN it gets its own app's only, and only with GetParameters", () => {
    expect(appCan("ssm:GetParameters", parameter("/ssd-workshop/apps/ada/WEATHER_KEY"))).toBe(true);
    for (const other of ["/ssd-workshop/apps/bob/WEATHER_KEY", "/ssd-workshop/apps/ada", "/ssd-workshop/apps/adam/K", "/ssd-workshop/apps/", "/ssd-workshop/alert-email", "/other/ada/K"]) {
      expect(appCan("ssm:GetParameters", parameter(other)), other).toBe(false);
      // Each layer refuses on its own.
      expect(allowedBy(boundary, "ssm:GetParameters", parameter(other), ADA), `boundary ${other}`).toBe(false);
      expect(allowedBy(appServer, "ssm:GetParameters", parameter(other), ADA), `policy ${other}`).toBe(false);
    }
    for (const action of ["ssm:GetParameter", "ssm:GetParametersByPath", "ssm:GetParameterHistory", "ssm:PutParameter", "ssm:DeleteParameter"]) {
      expect(appCan(action, parameter("/ssd-workshop/apps/ada/WEATHER_KEY")), action).toBe(false);
    }
    // Without the tag (any other role, or a role a session might make) the variable is missing and nothing matches.
    expect(allowedBy(boundary, "ssm:GetParameters", parameter("/ssd-workshop/apps/ada/WEATHER_KEY"), { "aws:PrincipalArn": ADA["aws:PrincipalArn"] })).toBe(false);
    expect(allowedBy(boundary, "ssm:GetParameters", parameter("/ssd-workshop/apps/ada/WEATHER_KEY"), DEPLOYER)).toBe(false);
    // Old pattern (the plan before the tag): any role could read every app's folder.
    const loose = withText("parameter/ssd-workshop/apps/${!aws:PrincipalTag/ssd-workshop-app}/*\n          # ECS network", "parameter/ssd-workshop/apps/*\n          # ECS network");
    expect(allowedBy(boundaryStatements(loose), "ssm:GetParameters", parameter("/ssd-workshop/apps/bob/K"), DEPLOYER)).toBe(true);
  });

  it("WHEN an app's server code touches the workshop's data, media, files, AI or other functions THEN its policy refuses it (its own log group aside)", () => {
    const TRIES: [string, string][] = [
      ["dynamodb:GetItem", `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${TABLE_NAME}`],
      ["dynamodb:Query", `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${TABLE_NAME}`],
      ["s3:GetObject", "arn:aws:s3:::ssd-workshop-apps-x/ada/index.html"],
      ["s3:PutObject", "arn:aws:s3:::ssd-workshop-app-media-x/ada/1"],
      ["sqs:SendMessage", `arn:aws:sqs:${REGION}:${ACCOUNT}:ssd-workshop-deploys`],
      ["bedrock:InvokeModel", `arn:aws:bedrock:${REGION}:${ACCOUNT}:inference-profile/eu.anthropic.x`],
      ["lambda:InvokeFunction", fn(`${APP_SERVER_ROLE_PREFIX}bob`)],
      ["lambda:UpdateFunctionCode", fn(`${APP_SERVER_ROLE_PREFIX}ada`)],
      ["iam:PassRole", role(`${APP_SERVER_ROLE_PREFIX}ada`)],
      ["logs:PutLogEvents", `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:${APP_SERVER_ROLE_PREFIX}bob:log-stream:x`],
      ["logs:PutLogEvents", `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:/aws/lambda/${APP_SERVER_ROLE_PREFIX}ada:log-stream:x`],
      ["secretsmanager:GetSecretValue", `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:ssd-workshop-github-AbCdEf`],
    ];
    for (const [action, resource] of TRIES) expect(appCan(action, resource), `${action} ${resource}`).toBe(false);
    expect(appCan("logs:PutLogEvents", `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:${APP_SERVER_ROLE_PREFIX}ada:log-stream:x`)).toBe(true);
    expect(appServer.map((st) => [st.Sid, st.Effect, list(st.Action)])).toEqual([
      ["OwnSecrets", "Allow", ["ssm:GetParameters"]],
      ["OwnLogs", "Allow", ["logs:CreateLogStream", "logs:PutLogEvents"]],
    ]);
    expect(template.Resources.AppServerPolicy?.Properties.ManagedPolicyName).toBe(APP_SERVER_POLICY_ARN.split("/").pop());
  });

  it("WHEN a workload role makes an app server role THEN only ssd-workshop-app-server-* on the workshop path, with the boundary, and only the app server policy attached", () => {
    const create = (resource: string, boundaryArn?: string) => allowedBy(boundary, "iam:CreateRole", resource, { ...DEPLOYER, ...(boundaryArn === undefined ? {} : { "iam:PermissionsBoundary": boundaryArn }) });
    const appRole = role(`${APP_SERVER_ROLE_PREFIX}ada`);
    expect(create(appRole, BOUNDARY_ARN)).toBe(true);
    expect(create(appRole)).toBe(false);
    expect(create(appRole, `arn:aws:iam::${ACCOUNT}:policy/other`)).toBe(false);
    for (const other of [role(`${APP_SERVER_ROLE_PREFIX}ada`, "/"), role("ssd-workshop-builder-task"), role("ssd-workshop-app-serverx"), `arn:aws:iam::${ACCOUNT}:user/ssd-workshop/${APP_SERVER_ROLE_PREFIX}ada`]) {
      expect(create(other, BOUNDARY_ARN), other).toBe(false);
    }
    const attach = (policy: string, boundaryArn = BOUNDARY_ARN) => allowedBy(boundary, "iam:AttachRolePolicy", appRole, { ...DEPLOYER, "iam:PermissionsBoundary": boundaryArn, "iam:PolicyARN": policy });
    // The condition names the policy by `!Ref AppServerPolicy` (the evaluator reads it as "Ref:AppServerPolicy"); its
    // name is checked against APP_SERVER_POLICY_ARN below.
    expect(attach("Ref:AppServerPolicy")).toBe(true);
    for (const policy of ["arn:aws:iam::aws:policy/AdministratorAccess", `arn:aws:iam::${ACCOUNT}:policy/ssd-workshop-deploy`, `arn:aws:iam::${ACCOUNT}:policy/ssd-workshop-app-server-x`]) {
      expect(attach(policy), policy).toBe(false);
    }
    expect(attach("Ref:AppServerPolicy", `arn:aws:iam::${ACCOUNT}:policy/other`)).toBe(false);
    // No other IAM write: inline policies, boundary changes, trust changes, deletes.
    for (const action of ["iam:PutRolePolicy", "iam:DeleteRolePermissionsBoundary", "iam:PutRolePermissionsBoundary", "iam:UpdateAssumeRolePolicy", "iam:DetachRolePolicy", "iam:DeleteRole", "iam:CreatePolicyVersion", "iam:CreateUser"]) {
      expect(allowsAction(boundary, action), action).toEqual([]);
    }
    expect(boundary.filter((st) => st.Effect === "Allow" && list(st.Action).some((a) => a.startsWith("iam:"))).map((st) => st.Sid)).toEqual(["PassWorkshopRoles", "AppServerFunctions", "AppServerRoles"]);
  });

  it("WHEN a workload role changes or calls Lambda THEN only app server functions, and never adds an invoke permission or a URL to one", () => {
    expect(allowedBy(boundary, "lambda:CreateFunction", fn(`${APP_SERVER_ROLE_PREFIX}ada`), DEPLOYER)).toBe(true);
    expect(allowedBy(boundary, "lambda:InvokeFunction", fn(`${APP_SERVER_ROLE_PREFIX}ada`), DEPLOYER)).toBe(true);
    for (const other of [fn(DEPLOYER_FUNCTION_NAME), fn(BUILD_LAUNCHER_FUNCTION_NAME), fn("ssd-workshop-app-serverx"), `arn:aws:lambda:us-east-1:${ACCOUNT}:function:${APP_SERVER_ROLE_PREFIX}ada`]) {
      for (const action of ["lambda:UpdateFunctionCode", "lambda:InvokeFunction", "lambda:CreateFunction"]) expect(allowedBy(boundary, action, other, DEPLOYER), `${action} ${other}`).toBe(false);
    }
    for (const action of ["lambda:AddPermission", "lambda:CreateFunctionUrlConfig", "lambda:UpdateFunctionUrlConfig"]) {
      expect(allowedBy(boundary, action, fn(`${APP_SERVER_ROLE_PREFIX}ada`), DEPLOYER), action).toBe(false);
    }
  });

  it("WHEN a role carries another app's tag, or the app server policy sits on another role THEN it reads no secret and writes no log (try 2, finding D)", () => {
    const SECRET = parameter("/ssd-workshop/apps/bob/WEATHER_KEY");
    const LOG = `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:${APP_SERVER_ROLE_PREFIX}bob:log-stream:x`;
    const BOB = { "aws:PrincipalArn": role(`${APP_SERVER_ROLE_PREFIX}bob`), [TAG]: "bob" };
    expect(allowedBy(appServer, "ssm:GetParameters", SECRET, BOB)).toBe(true);
    expect(allowedBy(appServer, "logs:PutLogEvents", LOG, BOB)).toBe(true);
    const wrong: Ctx[] = [
      { "aws:PrincipalArn": role(`${APP_SERVER_ROLE_PREFIX}ada`), [TAG]: "bob" },
      { "aws:PrincipalArn": role(`${APP_SERVER_ROLE_PREFIX}bob`, "/"), [TAG]: "bob" },
      { "aws:PrincipalArn": role(`${APP_SERVER_ROLE_PREFIX}bobby`), [TAG]: "bob" },
      { "aws:PrincipalArn": role("ssd-workshop-builder-task"), [TAG]: "bob" },
      { "aws:PrincipalArn": role(DEPLOYER_FUNCTION_NAME), [TAG]: "bob" },
      { "aws:PrincipalArn": role(`${APP_SERVER_ROLE_PREFIX}bob`) },
    ];
    for (const ctx of wrong) {
      expect(allowedBy(appServer, "ssm:GetParameters", SECRET, ctx), JSON.stringify(ctx)).toBe(false);
      expect(allowedBy(appServer, "logs:PutLogEvents", LOG, ctx), JSON.stringify(ctx)).toBe(false);
    }
    // Control: without the condition, a role named for ada but tagged bob reads bob's secrets.
    const loose = withText('            Condition:\n              ArnLike: {aws:PrincipalArn: !Sub "arn:aws:iam::${AWS::AccountId}:role/ssd-workshop/ssd-workshop-app-server-${!aws:PrincipalTag/ssd-workshop-app}"}\n          - Sid: OwnLogs', "          - Sid: OwnLogs");
    expect(allowedBy(statements(loose, "AppServerPolicy"), "ssm:GetParameters", SECRET, wrong[0])).toBe(true);
  });

  it("WHEN a workload role uses Lambda THEN only function actions on app server functions: no provisioned concurrency, layers, aliases, versions or code signing (try 2, finding H)", () => {
    const own = fn(`${APP_SERVER_ROLE_PREFIX}ada`);
    for (const action of ["lambda:CreateFunction", "lambda:UpdateFunctionCode", "lambda:UpdateFunctionConfiguration", "lambda:GetFunctionConfiguration", "lambda:PutFunctionConcurrency", "lambda:PutFunctionEventInvokeConfig", "lambda:DeleteFunction", "lambda:InvokeFunction", "lambda:TagResource"]) {
      expect(allowedBy(boundary, action, own, DEPLOYER), action).toBe(true);
    }
    for (const action of ["lambda:PutProvisionedConcurrencyConfig", "lambda:PublishVersion", "lambda:CreateAlias", "lambda:PublishLayerVersion", "lambda:PutRuntimeManagementConfig", "lambda:CreateCodeSigningConfig", "lambda:CreateEventSourceMapping"]) {
      expect(allowedBy(boundary, action, own, DEPLOYER), action).toBe(false);
      expect(allowedBy(boundary, action, `${own}:1`, DEPLOYER), `${action} :1`).toBe(false);
      expect(allowedBy(boundary, action, "*", DEPLOYER), `${action} *`).toBe(false);
    }
    // The deployer checks a reused role (GetRole): on app server roles only.
    expect(allowedBy(boundary, "iam:GetRole", role(`${APP_SERVER_ROLE_PREFIX}ada`), DEPLOYER)).toBe(true);
    expect(allowedBy(boundary, "iam:GetRole", role("ssd-workshop-builds-launcher"), DEPLOYER)).toBe(false);
    expect(list(boundary.find((st) => st.Sid === "AppServerFunctions")?.Action)).not.toContain("lambda:*");
  });

  it("WHEN the Claude user (or the deploy role) reads an app server's log events THEN it is refused; other workshop logs stay readable (try 2, finding C)", () => {
    const readPolicy = statements(template, "DeployPolicyRead");
    const claude = [...readPolicy, ...statements(template, "SessionPolicy")];
    const ctx = { "aws:PrincipalArn": `arn:aws:iam::${ACCOUNT}:user/ssd-workshop-claude` };
    const group = (name: string) => `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:${name}`;
    const APP = group(`${APP_SERVER_ROLE_PREFIX}ada`);
    const READS: [string, string][] = [
      ["logs:GetLogEvents", `${APP}:log-stream:2026/12/03/x`],
      ["logs:FilterLogEvents", APP],
      ["logs:FilterLogEvents", `${APP}:*`],
      ["logs:StartQuery", APP],
      ["logs:StartLiveTail", APP],
      ["logs:GetLogRecord", APP],
      ["logs:GetQueryResults", APP],
    ];
    for (const [action, resource] of READS) {
      expect(deniedBy(claude, action, resource, ctx), `${action} ${resource}`).toBe(true);
      expect(deniedBy(readPolicy, action, resource), `deploy role ${action}`).toBe(true);
    }
    // Control: without the deny, the session's log reads reach app server groups.
    const open = claude.filter((st) => st.Sid !== "NoAppServerLogsForSessions");
    expect(allowedBy(open, "logs:FilterLogEvents", APP, ctx)).toBe(true);
    for (const [action, resource] of [["logs:FilterLogEvents", group("ssd-workshop-api-admin")], ["logs:GetLogEvents", `${group("ssd-workshop-api-app-servers")}:log-stream:x`], ["logs:StartQuery", group("ssd-workshop-apps-deployer")]] as [string, string][]) {
      expect(allowedBy(claude, action, resource, ctx), `${action} ${resource}`).toBe(true);
    }
  });

  it("WHEN a workload role reads the GitHub key or writes deploy assets THEN the region is the workshop's and the one asset resource covers the bucket and its objects (try 2, finding H)", () => {
    const LAUNCHER = { "aws:PrincipalArn": BUILD_LAUNCHER_ROLE_ARN };
    expect(allowedBy(boundary, "secretsmanager:GetSecretValue", `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:ssd-workshop-github-AbCdEf`, LAUNCHER)).toBe(true);
    expect(allowedBy(boundary, "secretsmanager:GetSecretValue", `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:ssd-workshop-github-AbCdEf`, LAUNCHER)).toBe(false);
    for (const resource of [`arn:aws:s3:::ssd-workshop-cdk-assets-${ACCOUNT}`, `arn:aws:s3:::ssd-workshop-cdk-assets-${ACCOUNT}/x.zip`]) {
      for (const action of ["s3:PutObject", "s3:DeleteObject", "s3:PutBucketPolicy"]) expect(deniedBy(boundary, action, resource, DEPLOYER), `${action} ${resource}`).toBe(true);
      expect(deniedBy(boundary, "s3:GetObject", resource, DEPLOYER)).toBe(false);
    }
  });

  it("keeps the 3.31 denies: the deploy role and the Claude user read no app secret, whatever the new statements say", () => {
    const claude = [...statements(template, "DeployPolicyRead"), ...statements(template, "SessionPolicy")];
    const SECRET = parameter("/ssd-workshop/apps/ada/WEATHER_KEY");
    const tagged = { [TAG]: "ada" };
    for (const action of ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"]) {
      expect(deniedBy(deploy, action, SECRET, tagged), action).toBe(true);
      expect(deniedBy(claude, action, SECRET, { ...tagged, "aws:PrincipalArn": `arn:aws:iam::${ACCOUNT}:user/ssd-workshop-claude` }), action).toBe(true);
    }
    // The app server policy is the access stack's, so the deploy role cannot change it.
    const protect = statements(template, "DeployPolicy").find((st) => st.Sid === "ProtectAccessIdentities");
    expect(list(protect?.Resource).map(live)).toContain(APP_SERVER_POLICY_ARN);
    expect(allowedBy(deploy, "iam:CreatePolicyVersion", APP_SERVER_POLICY_ARN)).toBe(false);
  });

  it("names the policy, tag and prefix of infra/lib/config.ts", () => {
    expect(APP_SERVER_APP_TAG).toBe("ssd-workshop-app");
    expect(APP_SERVER_ROLE_PREFIX).toBe("ssd-workshop-app-server-");
    expect(templateText).toContain(`\${!aws:PrincipalTag/${APP_SERVER_APP_TAG}}`);
    const roles = boundary.find((st) => st.Sid === "AppServerRoles");
    expect(condValues(roles?.Condition, "ArnEqualsIfExists", "iam:PolicyARN")).toEqual([{ Ref: "AppServerPolicy" }]);
  });
});
