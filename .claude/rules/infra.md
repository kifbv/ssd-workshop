---
paths:
  - "infra/**"
---

# Infrastructure rules

- Never deploy from a session: no `cdk deploy`, `cdk destroy`, `cdk bootstrap` or CloudFormation
  writes. Workshop stacks deploy only from `main` (ticket 0.5).
- `infra/access/access-stack.yaml` is applied by Franck only, never by CI or a session.
- Every resource is named `ssd-workshop-*` (with the dash: `ssd-workshop*` is never used, in
  names or in policies) and tagged `project=ssd-workshop`.
- Every IAM role and instance profile uses the path `/ssd-workshop/` (CDK `path: "/ssd-workshop/"`
  on `Role` and `InstanceProfile`) and every role carries the `ssd-workshop-boundary` permissions
  boundary: the deploy rights reach only `role/ssd-workshop/*`, which keeps the deploy role (path
  `/`) out of reach. Roles that CDK constructs create for you (`BucketDeployment`, custom-resource
  providers, which emit a raw `AWS::IAM::Role`) default to path `/`: set `Path` and
  `PermissionsBoundary` on every `AWS::IAM::Role` with an Aspect, and test it on the synth output.
- Region `eu-central-1`; only CloudFront certificates live in `us-east-1`.
- DNS: only the `workshop.rankly.games` record and its certificate validation records may change.
- No account-wide CDK bootstrap: use `CliCredentialsStackSynthesizer` with the
  `ssd-workshop-cdk-assets-*` bucket for stacks with file assets. It also uploads the template
  there, so asset-free stacks in another region (or the one creating the bucket) use
  `LegacyStackSynthesizer` (inline template) and must keep no file assets.
- Never use `crossRegionReferences`: it writes SSM `/cdk/exports/*` through a Lambda the boundary
  forbids. Look resources up by fixed name instead.
- CDK constructs that bring their own Lambda (BucketDeployment, custom resources) need explicit
  `ssd-workshop-*` names on the function, role and layer (escape hatch): CloudFormation names a
  layer after its logical id, outside the deploy policy.
- A new paid AWS service or a cost estimate above $50/month is a Stop-and-ask case.
- `cdk synth` fails with "This app contains no stacks" on an empty app; keep at least one stack.
- aws-cdk-lib types break `exactOptionalPropertyTypes` (e.g. passing a synthesizer): assert to the
  CDK interface at the call site (`as IStackSynthesizer`); never turn the flag off.
- Give every named resource an explicit name starting `ssd-workshop-` (CloudFront functions, ECS
  clusters and task definition families, schedule groups, ...): CDK's generated names drop the
  dashes (`ssdworkshopsite...`), which the access policy refuses.
- CDK `crossRegionReferences` writes SSM parameters under `/cdk/exports/...`, outside the allowed
  `/ssd-workshop/*`: pass the us-east-1 certificate another way (e.g. a fixed parameter under
  `/ssd-workshop/`).
- API Gateway: CDK's `RestApi` creates an account-wide CloudWatch role (`PATCH /account`) unless
  `cloudWatchRole: false`; the access policy refuses it. The deploy job uses no GitHub environment
  (the role trusts only `refs/heads/main`).
- CloudFront: use AWS-managed cache and response-headers policies (`CachePolicy.CACHING_OPTIMIZED`,
  `ResponseHeadersPolicy.SECURITY_HEADERS`, ...). Origin access controls and custom policies have no
  tags, so the deploy rights can only create them: give them `RemovalPolicy.RETAIN`, and changing
  or deleting one needs Franck (or a replacement under a new name).
- The deploy policies deny (the deploy role is their only holder; the Claude user holds no writes since ticket 2.12):
  S3 ACLs (keep `BucketOwnerEnforced`, no legacy CloudFront logging bucket), S3 server access logging, inventory,
  analytics export, replication and bucket notifications, Lambda function URLs, resource policies on
  secrets, repositories, tables, parameters and log groups, DynamoDB exports, log subscription
  filters and log export tasks, SNS subscriptions other than workshop Lambda functions and queues,
  EventBridge targets outside the account, and Lambda invoke permissions for principals other than
  API Gateway, EventBridge, SNS and S3. The boundary carries the same sharing denies (except bucket
  notifications, which CDK's notifications handler needs), so workload roles cannot share either.
- Lambda permissions for a service principal: always set `sourceArn` (or at least
  `sourceAccount`) in CDK (`addPermission`, `grantInvoke`); IAM cannot require it, and without it
  another account's API, rule, topic or bucket could invoke the function.
- An `aws:RequestTag` condition is true for every resource a call names, also the existing ones it
  only refers to. Never put a parent ARN type (or `Resource "*"`) next to a create under a
  request tag alone: list per action only the ARN types it creates (AWS Service Authorization
  Reference, machine-readable at
  `servicereference.us-east-1.amazonaws.com/v1/<service>/<service>.json`), and require
  `aws:ResourceTag/project` on the parents (VPC, subnet, security group, route table, Elastic IP,
  network interface, launch template). The test's `EC2_PARENTS` table must name every EC2 create.
- EC2: `RunInstances` takes only project-tagged network interfaces, and a network interface that
  `RunInstances` creates itself has no resource tag yet: create the k3s node's interface first
  (`CfnNetworkInterface` with the project tag) and pass its id in the launch template. Volumes
  from snapshots are denied. k3s nodes use IMDSv2 with hop limit 1, so pods cannot reach the node
  role.
- ECS tasks run only on `ssd-workshop-*` clusters (`ecs:cluster` deny); service ARNs hold the
  cluster name, so services are limited the same way. `ecs:subnet` exists only on CreateService,
  UpdateService, CreateExpressGatewayService and UpdateExpressGatewayService; all four are pinned to
  `BUILDS_SUBNET_IDS`, and the test's `ECS_SUBNET_ACTIONS` must list every action with the key.
  `RunTask` and `StartTask` have no subnet key, so IAM cannot pin a task to subnets: the launcher
  must name the two subnets itself. `StartTask` is denied in the deploy policies and allowed nowhere in the boundary
  (since 3.32 no deny there either: no bounded role can call it), and under the boundary only the role
  `ssd-workshop-builds-launcher` may `RunTask` (`aws:PrincipalArn`). Before relying on a condition
  key, check that the action lists it in
  `servicereference.us-east-1.amazonaws.com/v1/<service>/<service>.json`: a negated operator on a
  key the action never carries denies every call, a `ForAnyValue` one denies none.
- EventBridge rules must name an event source `ssd-workshop.*` (deny on `events:source`, and on
  a pattern without a source). Schedules use EventBridge Scheduler (`scheduler:*` on
  `ssd-workshop-*`), not schedule rules; AWS service events such as ECS task state changes are
  not available as rules. Tasks are started only by the launcher Lambda's role and watched by
  polling `DescribeTasks` (a Step Functions or Scheduler role starting tasks would be refused).
- Tagging during create: CloudFront distributions and ACM certificates are tagged by CloudFormation in the create call (`TagOnCreateThroughCloudFormation`, requires `aws:CalledVia` CloudFormation and no project tag yet). Create them only through CloudFormation, never with a direct SDK call. CloudFormation resource import is denied.
- ACM certificates only for `workshop.rankly.games` and `*.workshop.rankly.games`
  (`acm:DomainNames`). CloudFormation calls `RequestCertificate` without tags and adds them with
  `AddTagsToCertificate` afterwards, so a request-tag condition alone refuses it
  (`CertificatesThroughCloudFormation`).
- SES sends only through the identities `ssd-workshop@rankly.games` and `rankly.games`, from
  `ssd-workshop@rankly.games`, and every send names the configuration set `ssd-workshop-email`
  (`ConfigurationSetName`): without it SES uses the domain's default set `rankly-dev` (another
  project's), which is refused.
- IAM roles on a path: before CreateRole, CloudFormation calls `iam:GetRole` by name, and for a
  role that does not exist yet IAM checks `role/<name>` without the path. The access stack
  therefore allows `iam:GetRole` (read only) on `role/ssd-workshop-*` as well as `role/ssd-workshop/*`.
- GitHub OIDC: GitHub sends this repository's subject in the ID form
  `repo:kifbv@7999713/ssd-workshop@1467373954:ref:refs/heads/main`, not `repo:kifbv/ssd-workshop:...`;
  check CloudTrail's `AssumeRoleWithWebIdentity` `userName` when a trust condition fails.
  The role trusts `refs/heads/main`, which also matches `pull_request_target`,
  `workflow_run`, `issue_comment` and `schedule` jobs on `main`. Only `.github/workflows/deploy.yml`
  may request `id-token: write` (never `write-all`), and it runs only on `push` to `main`
  (tested). Follow-up: a custom OIDC subject with `job_workflow_ref`.
- The access stack has six managed policies (the boundary, the deploy policies
  `ssd-workshop-deploy`, `-edge`, `-ec2`, `-read`, and `ssd-workshop-session`), each at most 6,144
  characters minified (tested), each listed in `ProtectAccessIdentities`. Deploy rights go on the
  deploy policies, which only the deploy role carries; if sessions need to see something, a read goes
  on `-deploy-read` or `ssd-workshop-session` (the Claude user carries only these two). The Claude
  user gets no writes (ticket 2.12).
- Every Allow on the Claude user is a read (the test's `isRead`) or one of `SESSION_EXCEPTIONS` (Bedrock
  invoke, SES `SendEmail` from the workshop sender to `SessionTestRecipients`, log reads and queries on workshop log groups): never a table
  item read, queue receive, secret value or parameter (participants' email addresses live in the table).
  A live check that writes or reads items runs as `AWS_PROFILE=franck`, never from a session.
  `isRead` also passes "Get" actions that return credentials (`ecr:GetAuthorizationToken`, `sts:GetFederationToken`,
  `s3:GetDataAccess`, `ec2:GetPasswordData`, ...): keep them in the test's `SESSION_FORBIDDEN`, never grant `s3:Get*`
  (or another service-wide `Get*`) to the user, and list `GetBucket*`/`GetObject*` instead (ticket 2.12 try 2).
- The Claude user's catch-all `OnlyReadsForSessions` (ticket 2.12 try 3) denies every action outside its `NotAction`
  list, because a resource policy naming the user needs no identity Allow in the same account. A new read or exception
  for sessions needs an Allow AND an entry there: a wildcard whose fixed part starts with a read verb
  (`Describe`/`Get`/`List`/`View`/`Validate`, never a bare `svc:*` or `svc:G*`), or the exception by exact name, checked
  against `servicereference.us-east-1.amazonaws.com/v1/<service>/<service>.json` (it must name a real action) and
  never matching `SESSION_FORBIDDEN`. A new wildcard Allow on the user also goes into the test's `SESSION_WILDCARDS`
  after a look at its expansion. A read that `-deploy-read` grants but sessions must not have (the budget: its
  subscribers hold Franck's address; SES identities) is simply left out of the `NotAction`. A wildcard read that is
  mostly fine but holds one bad action (`ec2:DescribeVerifiedAccess*` under `ec2:Describe*`) needs its own Deny.
- The Claude user gets IAM rights only through `ManagedPolicyArns` on `ClaudeUser` (tested: no inline `Policies`,
  `Groups`, no `Users`/`Groups`/`Roles` on a managed policy, and no IAM resource types beyond the six policies, the
  deploy role, the user and the OIDC provider).
- Session test emails: `ses:SendEmail` only (no `SendRawEmail`), to the addresses of the stack parameter
  `SessionTestRecipients` only (`ForAllValues:StringLike` `ses:Recipients` plus `Null` `ses:Recipients` `false`: without
  the `Null` guard a request without the key passes `ForAllValues`). Franck enters real test addresses at apply time;
  never write an address in the repository (the default is the SES simulator).
- A deny that sits on the deploy policies (`NoSelfAssume`, the sharing denies) does not reach the Claude user, which
  carries only `-deploy-read` and `ssd-workshop-session`: a deny the user needs goes on one of those two. Same-account
  role trust that names the user needs no identity Allow, so the user's own `NoAssumeForSessions` is what blocks it.
- A secret only Franck and one workload role may read (the GitHub App's key, ticket 2.6): deny the deploy principals
  everything on it but create/describe/tag with a `NotAction` list (`NoGitHubKey`, new AWS actions denied too), AND
  allow its read in the boundary to that one role only (`GitHubKeyForTheLauncherOnly`, a Deny for all others until
  3.32, now a launcher-only Allow in the workshop's region and the boundary's one Secrets Manager read), and deny the Claude user
  every write to (and invoke of) that role, its function and the CDK assets bucket (`NoLauncherForSessions`), and deny
  every workload role everything but reads on the assets bucket and its objects (`NoDeployAssetWrites`): otherwise a session creates or borrows the reader
  role, or plants its code directly or through a role it creates. Deploys from `main` stay trusted. Load the value only
  after Franck applied all four.
  `ssd-workshop-deploy` is too close to the 6,144-character limit: new denies go in another deploy policy
  (a deny for sessions in `-deploy-read` or `ssd-workshop-session`, which the Claude user carries).
- `ec2:DescribeLaunchTemplateVersions` is not available: the first ticket that deploys an EC2 launch
  template brings this to Franck before building. `ecs:DescribeTaskDefinition` (Resource `*` only) is
  granted to the deploy role since ticket 2.2 (accepted risk 15; the Claude user lost it in 2.12), never in the boundary.
- EC2: only Amazon-owned AMIs (`ec2:Owner` `amazon`, e.g. Amazon Linux 2023); tag specifications
  cover the instance and its volumes.
- Custom CloudWatch metrics use the namespace `ssd-workshop`.
- Reads of other projects' configuration are not granted (Lambda environments, other stacks' outputs,
  other APIs and distributions; task definitions are the one accepted exception, risk 15): name the
  workshop resource when reading.
- CDK generates names for some resources that take no name by default (e.g. the Origin Access
  Control of `S3BucketOrigin.withOriginAccessControl`): pass an explicitly named construct. The
  names test checks every `*Name` key at any depth.
- `RemovalPolicy.RETAIN` also applies when a failed first create rolls back: the retained resource
  (bucket, origin access control) stays, and the retry fails on its fixed name until it is deleted
  or renamed.
- The deploy workflow must never use `environment:`: it changes the OIDC subject to
  `repo:<owner>/<repo>:environment:<name>`, which the deploy role does not trust.
- The deploy workflow reads the role ARN and region from `infra/lib/config.ts` (through
  `infra/bin/print-deploy-settings.ts`); never hard-code the account id in a workflow.
- Only `deploy.yml` may ask for `id-token: write`; `ci.yml` runs on pull requests and gets no
  AWS access (tested).
- Lambda code: `NodejsFunction` bundles locally with esbuild (an `infra` dev dependency; no
  Docker) from `platform/api/handlers/`. Give each function its own named role and named log
  group (`logGroup` prop), and put the stack on `assetsBucketSynthesizer()`. API Gateway v2
  (`AWS::ApiGatewayV2::Api`, `::Stage`) takes `Tags` as a JSON map, not a list.
- API Gateway v2 through CloudFormation also calls the tags endpoint (`apigateway:POST` on
  `/tags/<url-encoded ARN>`) when it creates a tagged API or stage; the access stack allows it only
  via CloudFormation (`ApiGatewayTagOnCreateThroughCloudFormation`). A new service whose
  CloudFormation handler tags in a separate call needs the same check before its first deploy.
  A tagged stage is also checked as `apigateway:TagResource` (an action missing from the Service
  Authorization Reference) on `/apis/<id>/stages` (`ApiGatewayTagStagesOnCreate`): AWS error
  messages, not the reference, are the source of truth for tag-on-create actions.
- CloudFront behaviours that take writes (`/api/*`): viewer protocol `HTTPS_ONLY`, never
  `REDIRECT_TO_HTTPS` (a redirect turns POST into GET). A value from another region's stack
  (the API id for the us-east-1 edge stack) is a constant in `config.ts`; recreating that
  resource means updating the constant.
- `NodejsFunction` on Node 18+ runtimes leaves `@aws-sdk/*` out of the bundle by default (the runtime's
  copy is used): set `bundling.externalModules: []` so the function runs the tested SDK version and the
  synth test can `require` the bundle on its own.
- IAM cannot condition on a DynamoDB sort key: a role limited to a partition (`dynamodb:LeadingKeys`) can still
  write any item in it. Limit PutItem's attribute names (`dynamodb:Attributes`) and make readers require an
  attribute that role cannot write. A PutItem still replaces a whole item, so such a role can overwrite another
  item of the partition with only the allowed attributes (sign-in: an `ALLOW` entry, taking that person off the
  list, a denial of service, never added rights); when that matters, give the role its own partition (`CODE#`).
- `HttpLambdaIntegration` writes a route's path into the Lambda permission's source ARN as is, so a path
  parameter route (`/api/participants/{id}`) gets a literal `{id}`. Unverified until a deployed request
  proves it: whether API Gateway's invoke ARN for such a route matches that literal `{id}` (and works) or
  not. Until then, for a function behind such a route use `scopePermissionToRoute: false` (one permission,
  `<api id>/*/*/*`, still this API only), which works either way.
- DynamoDB `TransactWriteItems` has no IAM action of its own: each item is authorized as `PutItem`,
  `UpdateItem`, `DeleteItem` or `ConditionCheckItem`, with its own `LeadingKeys`/`Attributes` conditions.
  Under a `dynamodb:Attributes` list, return only `UPDATED_NEW`/`UPDATED_OLD`/`NONE` (`ALL_NEW` could
  return attributes outside it; enforce it with `StringEqualsIfExists` `dynamodb:ReturnValues`
  [`ATTRIBUTE_LIMITED_RETURN_VALUES`], ticket 2.5), and list `pk`/`sk` plus every name an expression uses, conditions included: also on a `ConditionCheckItem` whose
  expression names only `pk` (ticket 3.24 try 3: `["pk"]` alone would refuse the whole transaction), and on projected
  read lists, for consistency.
- A custom CloudFront policy (the pages' `ssd-workshop-pages-v1` response headers policy, ticket 1.6) can be created but
  never updated: a change to any of its settings must bump `PAGES_HEADERS_POLICY_VERSION`, which changes the name
  and the logical id (a new name alone is an in-place update), or the deploy fails on `UpdateResponseHeadersPolicy`.
  The same holds for the apps' policy (`APPS_HEADERS_POLICY_VERSION`, v2 since ticket 2.14's CSP change, v3 since 3.24's `allow-popups-to-escape-sandbox`, v4 since 3.30's https-everywhere CSP); the old
  version stays retained for Franck to delete.
- The site stack builds the pages (`buildWeb`, esbuild) at synth time into `cdk.out/ssd-workshop-web` and uploads that
  folder, not `platform/web`: a new static file must be added to `STATIC_FILES` in `platform/web/build.ts`.
- A Lambda function cannot invoke another, except the app-server router and tick invoking `ssd-workshop-app-server-*`
  (3.32: the boundary allows `lambda:InvokeFunction` only on those; invoke permissions are only for API Gateway, EventBridge, SNS and S3): hand work off through an `ssd-workshop-*` SQS queue and an
  event source mapping (ticket 1.7), with identity-based rights only (no queue policy: `sqs:AddPermission` is denied).
- An SQS-fed Lambda (batch size 1) gets a visibility timeout just above its timeout, and the last redelivery
  (`(maxReceiveCount - 1) x visibility + timeout`) must end before any "stale" cutoff the code uses, or retries find
  the work stale and the dead-letter queue never fills (ticket 1.7, tested in `app.test.ts`). Cap workers that call
  Bedrock with `maxConcurrency` on the event source.
- In tests, `expect.not.arrayContaining([a, b])` passes unless all of `a` and `b` are present: check each forbidden
  name with its own `not.toContain`.
- A `Vpc` in a stack with an account in `env` asks AWS for the account's zones at synth time, even with
  `availabilityZones` given (it validates them against `Stack.availabilityZones`): override the stack's
  `availabilityZones` getter with the fixed zones from `config.ts` (ticket 2.1); the app test checks the
  assembly lists no missing context. Set `restrictDefaultSecurityGroup: false` (the default group is untagged,
  and the restriction is a custom-resource Lambda).
- A role that must not touch a marker item (the data API and an app's `LIVE` marker, ticket 2.4) gets no write in the
  marker's partition at all: put the role's items under another prefix (`APPDATA#` beside `APP#`) and check that the
  `StringLike` patterns cannot overlap (`APP#*` never matches `APPDATA#...`, since the `#` comes right after `APP`).
- An HTTP API route that must answer a CORS preflight itself (the data API, ticket 2.4) gets an explicit `OPTIONS`
  route to the function, and the API keeps no `corsPreflight`: with one, API Gateway answers `OPTIONS` itself.
- API Gateway's own answers (a route throttle's 429) carry no CORS headers, so a sandboxed app cannot read them: the
  data API's CloudFront behaviour `/api/apps/*` (before `/api/*`) adds `Access-Control-Allow-Origin: *` with a custom
  response headers policy (`ssd-workshop-app-data-v1`, CORS `originOverride: true` so the function's own header is
  replaced, not doubled), which keeps the managed SecurityHeadersPolicy's headers (ticket 2.4).
- S3 behind an origin access control answers a missing key with 403 (CloudFront may not list the bucket): the
  distribution's custom error response 403 -> `/404.html` (status 404) gives the plain page, for every behaviour
  (ticket 2.5). Never map 404 there: the API's own JSON 404s would become the page.
- A bucket only one role may write (the apps bucket, ticket 2.5): a bucket policy `Deny` of the object-changing actions
  for `AnyPrincipal` with `ArnNotEquals` `aws:PrincipalArn` [role ARN with path, same without] keeps even the deploy
  role and the Claude user out; bucket-level actions stay allowed so deploys can still manage the bucket (a deny there
  could lock CloudFormation out). The boundary allows workload roles `s3:*` on `ssd-workshop-*`, so the synth test must
  fail when any role is granted the bucket's policy, lifecycle, website, CORS or deletion actions on it. Limit the
  CloudFront read to the workshop distribution's exact ARN (`DISTRIBUTION_ARN`), not `distribution/*`.
- A queue that makes a worker publish (the deploy queue, ticket 2.5) gets its senders checked on the synth output: a test
  fails when any IAM policy may `sqs:SendMessage` to it (by name, ARN, logical id or wildcard) other than the one
  allowed sender (since ticket 2.9: the builder task role `ssd-workshop-builder`, the deploy queue's only sender; the
  GitHub secret's only reader is the launcher role; both tested on the synth output).
- CloudFront Function code lives in a plain `.js` file (`FunctionCode.fromFile`, inlined in the template, no asset) that
  a test evaluates (`new Function(code + "return handler;")`); `AWS::CloudFront::Function` takes `Tags`.
- A role whose `GetItem` is limited by `dynamodb:Attributes` also needs `StringEquals` `dynamodb:Select` =
  `SPECIFIC_ATTRIBUTES`: a GetItem without a `ProjectionExpression` returns the whole item, and the attribute list alone
  may let it through (ticket 2.8, for 2.9's builder role).
  The same holds for `Query` (ticket 3.4 try 2: `SPECIFIC_ATTRIBUTES`, or `COUNT` for a count). Writes carry no
  `dynamodb:Select`, so a `StringEquals` on it denies them: put reads and writes of a partition in separate statements
  (`StringEqualsIfExists` on Select may let a read without a projection through), and set `Select` explicitly on a
  projected Query.
- A schedule that must run a Lambda (the stuck-build check, ticket 2.9) goes EventBridge Scheduler → an
  `ssd-workshop-*` SQS queue → event source mapping: the boundary has no `lambda:InvokeFunction` for a scheduler role.
  `AWS::Scheduler::Schedule` takes no tags (it is in `NOT_TAGGABLE`).
- ECS task log groups are named `/ecs/ssd-workshop-*` (the access stack's log rights name that prefix); the names test
  strips `/ecs/` before checking the `ssd-workshop-` start. A container's `Name` inside a task definition is not a
  resource name (`NOT_NAME_PATHS`).
- A container image is pinned by digest (`ContainerImage.fromEcrRepository(repo, "sha256:...")`, context
  `builderImageDigest`, passed by the deploy workflow after its push), so pushing a tag cannot change what tasks run.
  CI's synth uses a placeholder digest.
- `NodejsFunction` bundles are CommonJS: code that a Lambda bundles must not use `import.meta` at load (esbuild
  warns "import.meta is not available" and it is `{}` at run time); keep path helpers that need it in functions not
  called by the handler, or in a separate module (`platform/api/github/template-files.ts`, ticket 2.9). Files the
  function needs next to it are copied in `commandHooks.afterBundling`, and a synth test compares them with the source.
- Docker Hub rate-limits anonymous pulls (429 in sessions and CI): base images come from the ECR Public mirror
  `public.ecr.aws/docker/library/<image>:<exact version>`. ECR Public also rate-limits anonymous pulls from GitHub's
  shared runners (429 on the first deploy after 2.9): the deploy workflow logs in first (`aws ecr-public
  get-login-password --region us-east-1`, as the deploy role: `ecr-public:GetAuthorizationToken` and
  `sts:GetServiceBearerToken` WITHOUT an `sts:AWSServiceName` condition: with `ecr-public.amazonaws.com` the live
  login was denied) and retries the build 3 times. Unit tests of a condition cannot prove the real request carries it:
  check a new login or token right live (as the Claude user, printing no token) before handing the template over.
- In a session, `docker build` cannot reach npm through the agent proxy's TLS (SELF_SIGNED_CERT_IN_CHAIN): build a
  local copy of the Dockerfile that mounts the proxy CA (`--build-context`, `NODE_EXTRA_CA_CERTS`); never commit it.
- A deny "for every role but X" in the boundary (ticket 2.9 try 2): `ArnNotLike` `aws:PrincipalArn`
  `arn:aws:iam::<account>:role*/<name>` covers X with and without its path in one value (a role name is unique in
  an account), half the size of listing both forms; test look-alikes (`x-<name>`, `<name>x`, `<name>-execution`). The
  boundary is close to 6,144 characters (6,133 after 3.31's SSM change, 6,131 after 3.21's Transcribe statement; 5,978 after 2.9's access review; `-deploy-read` 5,155 and `-ec2` 4,405 after the 2.9 follow-up): check the size test
  before adding to it. Every role such a deny lets through by name is then a target to borrow: deny the Claude user everything but reads on it (and on the
  functions that run as it) in `NoLauncherForSessions` (ticket 2.9 try 3), or a
  session passes it to its own task or function. `role*/<name>` works only in a condition: IAM rejects it in a
  `Resource` ("IAM resource path must either be "*", root, or start with user/, ..."; the access stack update after
  2.9 rolled back) and cfn-lint does not catch it. Name the role with its path (`role/ssd-workshop/<name>`) there;
  a test checks every IAM ARN in a `Resource`/`NotResource`.
- Lambda has no condition key for an event source mapping's queue, and calls by mapping UUID may carry no
  `lambda:FunctionArn`: keep sessions off a queue's consumers with an unconditional deny of
  `lambda:Create/Update/DeleteEventSourceMapping` for the Claude user (`NoEventSourcesForSessions`, ticket 2.9 try 3).
  The same holds for deploys: CloudFormation reads a mapping by UUID before deleting it, checked on Resource `*` with no
  function ARN, so a `lambda:FunctionArn` condition alone makes every mapping delete (and so every rollback) fail:
  allow the read on `*` and changes on mappings tagged `project=ssd-workshop`.
- EventBridge Scheduler names the schedule GROUP (`schedule-group/default`), not the schedule, as `aws:SourceArn` when
  it assumes a role; a schedule ARN in the trust makes CreateSchedule fail.
- An ECS task's container overrides are readable by anyone with `ecs:DescribeTasks` on it (and in CloudTrail's RunTask
  `requestParameters`): a secret passed there (2.9's builder token) needs `DescribeTasks` denied to sessions and, in the
  boundary, to every role but the one that must watch the task; and the action that would turn the secret into an
  effect (the deploy message) denied too, so a leak alone changes nothing live.
- Validate CDK context (`builderImageDigest`) at the top of `buildApp`, before any stack: a stack's constructor runs
  after every earlier stack has bundled its Lambdas, so a refusal test that waits for it times out on CI's runner. One
  helper in `config.ts` holds the rule for both places.
- AWS WAF for CloudFront (ticket 3.13): the web ACL has scope `CLOUDFRONT`, lives in us-east-1 (edge stack) and the
  distribution names it by ARN (`webAclId: webAcl.attrArn`, same stack). CloudFront's custom error responses also
  apply to WAF's answers: with the distribution's 403 -> `/404.html` mapping, a WAF block would look like a missing
  page, so the block action uses a custom response code (429) that is not remapped. Size a per-address rate limit for
  a whole room behind one venue NAT (every participant's polling plus their apps), not for one person.
- A value sessions must not read (Franck's alert address, ticket 3.13) never goes into CDK context or a template:
  sessions can `cloudformation:GetTemplate` every `ssd-workshop-*` stack. Use a CloudFormation dynamic reference to an
  SSM String parameter under `/ssd-workshop/` that Franck creates (`{{resolve:ssm:<name>:<version>}}`, version pinned
  in `config.ts` so a change is reviewed and re-deployed), keep the resource in its own stack so the access stack can
  deny that stack's events and drift results to sessions, and never use GitHub variables (printed in the public deploy
  log) or secrets (the deploy workflow test forbids `secrets.`).
- Cost Explorer (`AWS::CE::*`, ticket 3.13): us-east-1; tags are `ResourceTags` (CDK's `Tags.of` fills them; they are
  create-only, so a tag change replaces the resource); ARNs carry only a generated id, so IAM limits them by tag; an
  EMAIL subscriber takes only DAILY or WEEKLY (IMMEDIATE needs SNS). On-demand Bedrock calls carry no cost allocation
  tag, so a monitor on `project=ssd-workshop` misses the AI spend.
- ECS `ListTasks` has no task resource (only `container-instance`): grant it on `Resource *` with `ArnEquals`
  `ecs:cluster` = the cluster's ARN, and it must also be in the boundary (`AccountWideServiceCalls`, ticket 3.14). Watching
  tasks for something IAM cannot pin (RunTask's subnets, risk 1) goes in the launcher's minute check, the only role
  allowed to describe and stop build tasks (`WatchBuildsLauncherOnly`); an EventBridge rule on ECS events is refused.
- A `beforeAll` that synthesizes the CDK app needs an explicit timeout (`120_000`): CI runners are slower than vitest's
  default 10 s (`HookTimeoutError` in the Deploy run on main, `infra/lib/app.test.ts`).
- CloudFront strips `Authorization` from GET and HEAD unless a cache policy includes it, except (AWS knowledge center)
  with caching off and the AllViewer / AllViewerExceptHostHeader origin request policy, which the `/api/*` behaviours
  use. A route that needs the header on a GET (3.25 try 2's `?whoami=1`) is checked live after the deploy
  (`infra/README.md`), and the client must degrade if it arrives without it.
- A bucket only one role writes but an operator command must clean (the media bucket, ticket 3.18): the bucket policy
  denies only the Put-type object actions to everyone but that role, and leaves `DeleteObject` to identity policies, so
  Franck's `npm run participant -- reset` can delete; the synth test then fails when any IAM policy but that role's may
  write OR delete there. Files that anyone with a token can delete get a short CloudFront `s-maxage` (an hour since 3.18
  try 2, so a photo deleted by mistake leaves the CDN quickly; browsers `max-age` a day, no `immutable`) instead of an
  invalidation per delete: invalidations cost $0.005 a path beyond 1,000 a month, and a caller could drive them.
- A change to the WAF web ACL (a new rule, ticket 3.18) needs `wafv2:UpdateWebACL`. The repository's access stack does
  not hold it: the deploy role has it through the standalone policy `ssd-workshop-deploy-safety-nets` (ticket 3.13,
  statement `WafManageWorkshopAcl`, applied by Franck outside the access stack), so no access-stack change is needed;
  check that policy (`/mnt/project-files/phase-3/ticket-3.13/deploy-safety-nets.json`) before asking for one, and ask
  Franck only to confirm it is still attached.
- A WAF rule's `FieldToMatch.SingleHeader` is typed `any` in CDK (`CfnWebACL`): write it in CloudFormation's case
  (`{ Name: "authorization" }`), and add header names (`SingleHeader.Name`, a custom response's `ResponseHeaders[].Name`)
  to the names test's `NOT_NAME_PATHS`. A WAF answer an app must read (3.18's media-auth 401) carries
  `access-control-allow-origin: *` in its custom response headers and the API's own JSON body (a custom response body).
- A WAF junk filter on a header must agree with how the function parses it: `checkAppWrite` reads `Bearer` in any case,
  so the filter compares after a `LOWERCASE` transformation with `bearer ` (3.18 try 3). A junk filter lets a made-up
  token through, so a route throttle shared by every caller (API Gateway's per-route rate) can be held at 429 by one
  address: add a per-address WAF rate rule scoped to that route (rate-based statement with a scope-down AND of method
  and path; 3.18's `ssd-workshop-media-write-rate`, 150 per 5 minutes) so filling the shared throttle takes several
  addresses. Cover every method of the route (3.18: `PUT` and `DELETE` counted together; the `OPTIONS` preflight, one per
  upload, gets its own per-address rule, `ssd-workshop-media-preflight-rate`, 300 per 5 minutes, rather than a higher
  throttle, since raising a throttle raises the cost at the cap; a synth test checks each shared throttle needs at
  least 3 addresses to fill), and match paths after
  `URL_DECODE` then `NORMALIZE_PATH`, or `/api//apps/...` skips a `STARTS_WITH "/api/apps/"` match.
- A WAF web ACL's `Description` must match `^[a-zA-Z0-9=:#@/\-,.][a-zA-Z0-9+=:#@/\-,.\s]+...$` (no `;`, no quotes): `cdk synth` prints only a warning (F3031) and the deploy would fail; the synth test checks it (ticket 3.18 try 2).
- Amazon Transcribe (ticket 3.21): `StartTranscriptionJob` has no resource type in the Service Authorization Reference,
  so it is granted on `Resource "*"` and limited by conditions (`aws:RequestedRegion`, `transcribe:OutputBucketName`,
  `transcribe:OutputKey` `transcripts/*`); `Get`/`DeleteTranscriptionJob` take `transcription-job/ssd-workshop-*`.
  Passing `Tags` on Start may need `transcribe:TagResource`: jobs stay untagged and are deleted after reading. Transcribe
  writes the result with the caller's rights (forward access sessions), so a bucket policy deny on that prefix would
  refuse it: leave the result prefix to identity policies (`NotResource`) and check live that the result arrives.
  The boundary's Transcribe statement is on `Resource "*"` for every bounded role, so the synth test fails when any IAM
  policy but the AI role's names a `transcribe:` action (or a wildcard or `NotAction` reaching one, ticket 3.21 try 2).
- A CloudFront response headers policy with CORS `originOverride: true` replaces the function's
  `Access-Control-Allow-Methods` too: a route with a new method (3.21's POST) needs it in the policy's list and a new
  policy version, or browsers refuse the preflight.
- An access-stack template handed to Franck must hold every change he has already applied (hand-made fixes, earlier
  tickets' statements): he applies the whole file, so a template built from an older copy silently takes back what is
  live. Before writing the note, diff the template against the last applied version he named and list each change.
- SSM Parameter Store (ticket 3.31): `GetParametersByPath` on a parent path (`/ssd-workshop/`) returns its children's
  values, and IAM checks only the path asked for, so a deny on `parameter/ssd-workshop/apps/*` does not stop it: deny
  `ssm:GetParametersByPath` on `*` as well. `DescribeParameters` takes only `Resource "*"` (it lists every parameter in
  the account): keep per-item facts (a "set on" date) in the table instead. A SecureString under the AWS-managed
  `aws/ssm` key needs no `kms:` right (the key policy allows the account's principals via SSM). Bounded roles read no
  parameter while the boundary has no `ssm:GetParameter*` Allow; the one reader to come (3.32's
  `ssd-workshop-app-server-*`) gets a narrow Allow, and a synth test checks no other role names a read.
- Boundary room (ticket 3.32, 6,144 characters): an action the boundary allows on no resource needs no explicit deny
  there (no bounded role can call it): drop the deny, and test it as "never allowed" per resource (`allowsAction`, and
  `allowedBy` on workshop-named ARNs for several principals) so a later Allow that covers it fails the test. An Allow
  for everyone plus a Deny for all but one role is shorter as one Allow with an `ArnLike aws:PrincipalArn
  role*/<name>` condition. Allow statements with no condition and `Resource "*"` merge into one.
- A per-role scope without one statement per role: IAM policy variables. A role tagged `ssd-workshop-app=<nick>` reads
  `parameter/ssd-workshop/apps/${aws:PrincipalTag/ssd-workshop-app}/*` only; an untagged role matches nothing. In a
  CloudFormation `!Sub`, write `${!aws:PrincipalTag/...}` (else Sub fails on an unknown variable). The access test's
  evaluator fills `${...}` from the request context (missing = no match) and knows `...IfExists` operators.
- A role a workload creates at run time (3.32's app server roles): the creator may `iam:CreateRole` and
  `iam:AttachRolePolicy` only on a name prefix and path, with `iam:PermissionsBoundary` equal to the boundary (both
  carry the key) and `ArnEqualsIfExists iam:PolicyARN` naming the one access-stack policy it may attach (CreateRole has
  no policy ARN); `iam:PassRole` with `iam:PassedToService` (StringEqualsIfExists when the statement also holds actions
  without that key); no inline policies, so the boundary needs no cap on `PutRolePolicy`. CreateRole with tags also
  needs `iam:TagRole`, Lambda `CreateFunction` with tags `lambda:TagResource`, and `CreateLogGroup` with tags
  `logs:TagResource`.
- A deploy step that calls a service only an access stack change allows (3.32's Lambda and IAM calls) makes no such call
  when it has nothing to do (a registry item says whether the app ever had server code), so deploys keep working until
  Franck applies the access stack. A cleanup that must also catch what a half-finished run left (3.32 try 2: a function
  without its registry item) may make the call anyway, ignoring `AccessDeniedException` only when the registry says
  there is nothing; write the registry item FIRST on create, so a run that stops later leaves a record.
- A policy variable that scopes a role by its tag (`${aws:PrincipalTag/x}`) trusts whoever can tag: pin the statement to
  the role's own name too (`ArnLike aws:PrincipalArn .../role/<path>/<prefix>${aws:PrincipalTag/x}`, 3.32 try 2), limit
  the creator's `iam:CreateRole`/`iam:TagRole` with `ForAllValues:StringEquals aws:TagKeys`, and check a reused role's
  tag, boundary and path (`iam:GetRole`) before trusting it. The access test's evaluator fills variables in condition
  values too (missing = the key's check fails), and its size count turns Sub's `${!x}` into IAM's `${x}`.
- Log groups whose events may hold visitors' data (3.32's app server logs): deny sessions the event reads
  (`GetLogEvents`, `FilterLogEvents`, `StartQuery`, `StartLiveTail`, `GetLogRecord`, `GetQueryResults`, all on
  `log-group:`; `GetLogEvents` on a log stream, which the group's `*` covers) in `-deploy-read`
  (`NoAppServerLogsForSessions`), never by dropping the general log read.
- SES bounce and complaint events (ticket 3.34): a configuration set event destination to the default EventBridge bus
  (`AWS::SES::ConfigurationSetEventDestination`, `MatchingEventTypes` lower-case `bounce`/`complaint`) plus a rule on
  `aws.ses` that matches `detail.mail.tags` (`ses:configuration-set` and the app's own tag): both in the access stack,
  since the deploy policies deny rules whose source is not `ssd-workshop.*`. The API stack adds only the function's
  invoke permission (`events.amazonaws.com`, `sourceArn` the rule's fixed ARN from `config.ts`, `sourceAccount`).
- A route whose callers are other workloads (3.34's email route, called by apps' server code) still needs the WAF pair
  every shared-throttle route gets (a Bearer junk filter with the route's own 401 body, and a per-address rate rule below
  a third of the throttle; 3.34 try 2's `ssd-workshop-email-auth` / `-email-rate`): anyone can call it with a made-up
  key. Lambda functions outside a VPC share AWS's outgoing addresses, so size the limit for several apps behind one.
- A WAF rule for ONE route under `/api/apps/<nick>/...` matches that route's path exactly (an inline `RegexMatchStatement`,
  `^/api/apps/[A-Za-z0-9-]{3,20}/email$`, after `URL_DECODE` + `NORMALIZE_PATH`), never `STARTS_WITH` + `CONTAINS "/email"`:
  that also caught `/api/apps/x/server/emails` and every route of an app named `email...` (3.34 try 3). The inline regex
  needs only `wafv2:UpdateWebACL` (a RegexPatternSet is another resource the deploy role cannot make) and costs fewer
  WCU than two byte matches; the synth test runs the regex on paths that must and must not match.
- A DynamoDB secondary index's projection (`nonKeyAttributes`) cannot change in place (CloudFormation fails the update;
  it needs a new index under a new name): to stop a role reading a projected name, narrow the role's
  `dynamodb:Attributes` list and leave the projection (ticket 3.41, `FACILITATOR_INDEX_UNREAD_ATTRIBUTES`).
- Some sessions have no Docker daemon at all (`/var/run/docker.sock` missing, ticket 3.37): the builder image then cannot be
  built from the session; say so, and rely on the deploy workflow's build and smoke run (`chromium-smoke.mjs`).
