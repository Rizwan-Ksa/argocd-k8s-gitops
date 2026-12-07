# ArgoCD + Helm + GitOps + AWS EKS: Learning Reference

Personal reference built while learning ArgoCD step by step, using a production-style project (EKS, ECR, Helm, App of Apps, Image Updater, Terraform) and practising locally on Windows with minikube.

> Replace `<your-username>` with your GitHub username in every example. The repo used while learning was `argocd-k8s-gitops`.

## Table of contents

1. [The big picture](#1-the-big-picture)
2. [Core concepts](#2-core-concepts)
3. [Local setup (Windows + minikube)](#3-local-setup-windows--minikube)
4. [First Application and the reconcile loop](#4-first-application-and-the-reconcile-loop)
5. [Helm from scratch](#5-helm-from-scratch)
6. [Environments: dev and prod layout](#6-environments-dev-and-prod-layout)
7. [App of Apps, AppProject and ApplicationSet](#7-app-of-apps-appproject-and-applicationset)
8. [Cleaning up and teardown](#8-cleaning-up-and-teardown)
9. [Troubleshooting log (real errors we hit)](#9-troubleshooting-log-real-errors-we-hit)
10. [Production on AWS: the Terraform folder](#10-production-on-aws-the-terraform-folder)
11. [Production release flow (Image Updater and gitops.py)](#11-production-release-flow-image-updater-and-gitopspy)
12. [Command cheat sheet](#12-command-cheat-sheet)
13. [Roadmap: what is left to learn](#13-roadmap-what-is-left-to-learn)

---

## 1. The big picture

Git describes what should run. ArgoCD makes the cluster match Git. Image Updater edits Git when a new image appears. Nobody runs `kubectl apply` by hand (except one bootstrap file).

```mermaid
flowchart LR
  ECR[ECR registry<br/>new image tag] --> IU[Image Updater<br/>polls ECR]
  IU -->|writes new tag| GIT[Git repo]
  GIT --> ARGO[ArgoCD<br/>detects change]
  ARGO --> EKS[EKS cluster<br/>dev and prod pods]
```

### The project we studied (the zip)

| Folder | What it is | Role |
|---|---|---|
| `myapp/`, `java-app/` | Flask app and Quarkus app with Dockerfiles | Code that becomes container images |
| `terraform/` | 13 `.tf` files | Builds the AWS infrastructure (VPC, EKS, nodes, IAM, ArgoCD, Image Updater) |
| `argocd/` | `root-app.yaml` and `project/` (AppProject, ApplicationSet, repo secret, kustomization) | Bootstrap using the App of Apps pattern |
| `k8s-private-repo/` | Helm charts, `envs/dev` and `envs/prod` Applications, `gitops.py` | Desired state of the cluster that ArgoCD watches |

---

## 2. Core concepts

ArgoCD runs inside the cluster and loops forever:

1. **Read** desired state from Git (plain YAML, Helm or Kustomize).
2. **Compare** it with the live state in the cluster.
3. **Reconcile** if they differ, automatically or when you click Sync.

| Term | Meaning |
|---|---|
| Application | "Take this path in this repo and deploy it to this cluster and namespace" |
| Synced / OutOfSync | Live state matches Git, or it does not |
| Healthy / Degraded | Whether the pods are actually working |
| Drift | Someone changed the cluster by hand |
| `selfHeal: true` | ArgoCD reverts drift automatically |
| `prune: true` | ArgoCD deletes cluster resources that were removed from Git |
| Finalizer | "Delete my children before you delete me" (`resources-finalizer.argocd.argoproj.io`) |
| AppProject | Permission boundary: allowed repos, namespaces, resource kinds |
| ApplicationSet | One template plus a list that stamps out many Applications |

An `Application` is itself just a Kubernetes object, so ArgoCD can manage Applications with other Applications (App of Apps).

**ArgoCD vs Terraform:** ArgoCD reconciles continuously. Terraform only acts when you run it.

---

## 3. Local setup (Windows + minikube)

Prerequisites: Docker Desktop, minikube running, ArgoCD installed in the `argocd` namespace.

```powershell
# Keep this window open while you work
kubectl port-forward svc/argocd-server -n argocd 8080:443
```

Open `https://localhost:8080` (ignore the self-signed certificate warning). Username `admin`.

```powershell
# Read the initial admin password
kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath="{.data.password}" | % { [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($_)) }
```

Build the app image inside minikube so no registry is needed:

```powershell
cd path\to\myapp
minikube image build -t myapp:0.1.0 .
minikube image ls | findstr myapp
```

Useful tools: `winget install Helm.Helm`, `winget install Hashicorp.Terraform`.

---

## 4. First Application and the reconcile loop

Save as `guestbook.yaml`:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: guestbook
  namespace: argocd
spec:
  project: default
  source:
    repoURL: https://github.com/argoproj/argocd-example-apps.git
    targetRevision: HEAD
    path: guestbook
  destination:
    server: https://kubernetes.default.svc   # "the cluster ArgoCD runs in"
    namespace: dev
  syncPolicy:
    syncOptions:
      - CreateNamespace=true
```

```powershell
kubectl apply -f guestbook.yaml
kubectl get pods -n dev
```

Without `automated` the app shows **OutOfSync / Missing**: ArgoCD detects but does not act. Click **Sync**.

**Drift test:**

```powershell
kubectl scale deployment guestbook-ui -n dev --replicas=3   # now OutOfSync
```

Add self-healing and re-apply:

```yaml
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
    syncOptions:
      - CreateNamespace=true
```

ArgoCD reverts the replica count within seconds. Changes made directly in the cluster do not last; change Git instead.

---

## 5. Helm from scratch

Why Helm: write the Deployment once, let each environment supply different values.

### Chart structure we built by hand

```
k8s-gitops/
└── helm-charts/
    └── users/
        ├── Chart.yaml
        ├── values.yaml
        └── templates/
            ├── deployment.yaml
            └── service.yaml
```

> The chart folder must be at the **repo root** on the branch ArgoCD watches. A nested folder (for example `k8s-private-repo/helm-charts/...`) causes `app path does not exist`.

**`Chart.yaml`**

```yaml
apiVersion: v2
name: users
description: Users service
type: application
version: 0.1.0
appVersion: "0.1.0"
```

**`values.yaml`** (defaults, overridden by Application parameters)

```yaml
replicaCount: 1

image:
  repository: myapp
  tag: "0.1.0"
  pullPolicy: IfNotPresent

service:
  port: 8080

probePath: /healthz
```

**`templates/deployment.yaml`**

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Release.Name }}
  labels:
    app: {{ .Release.Name }}
spec:
  replicas: {{ .Values.replicaCount }}
  selector:
    matchLabels:
      app: {{ .Release.Name }}
  template:
    metadata:
      labels:
        app: {{ .Release.Name }}
    spec:
      containers:
        - name: {{ .Chart.Name }}
          image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"
          imagePullPolicy: {{ .Values.image.pullPolicy }}
          ports:
            - name: http
              containerPort: {{ .Values.service.port }}
          livenessProbe:
            httpGet:
              path: {{ .Values.probePath }}
              port: http
            initialDelaySeconds: 3
            periodSeconds: 5
          readinessProbe:
            httpGet:
              path: {{ .Values.probePath }}
              port: http
            initialDelaySeconds: 3
            periodSeconds: 5
```

**`templates/service.yaml`** (note the dash: `ports` is a **list**)

```yaml
apiVersion: v1
kind: Service
metadata:
  name: {{ .Release.Name }}
spec:
  type: ClusterIP
  selector:
    app: {{ .Release.Name }}
  ports:
    - port: {{ .Values.service.port }}
      targetPort: http
```

| Placeholder | Source |
|---|---|
| `.Values.x.y` | `values.yaml` or an override |
| `.Release.Name` | Install name. With ArgoCD this is the Application name (for example `users-dev`) |
| `.Chart.Name` | `name:` in `Chart.yaml` |

### Value precedence

Chart defaults (`values.yaml`) < values files < Application `helm.parameters`. The last one wins. This is how `image.tag` is changed per environment and by Image Updater.

### Test the chart before Git or ArgoCD

```powershell
cd helm-charts
helm lint users
helm template users-dev ./users
helm template users-dev ./users --set image.tag=0.2.0 --set replicaCount=3
helm show values users
```

Validate against the real Kubernetes schema (catches errors that lint does not):

```powershell
helm template users-dev .\helm-charts\users | kubectl apply --dry-run=server -f -
```

### Push to GitHub

```powershell
git init
git add .
git commit -m "add users helm chart"
git branch -M main
git remote add origin https://github.com/<your-username>/k8s-gitops.git
git push -u origin main
```

Always verify in the browser that `helm-charts/users/Chart.yaml` exists at the top level.

### Test the running app

```powershell
kubectl port-forward svc/users-dev -n dev 9090:8080
# open http://localhost:9090/healthz  ->  {"message":"healthy"}
```

---

## 6. Environments: dev and prod layout

The chart is written once. Each environment is a small Application file pointing at the chart.

```
k8s-gitops/
├── helm-charts/users/                 # HOW to deploy (shared)
└── envs/
    ├── dev/users/application.yaml     # WHAT to deploy in dev
    └── prod/users/application.yaml    # WHAT to deploy in prod
```

**`envs/dev/users/application.yaml`**

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: users-dev
  namespace: argocd
  finalizers:
    - resources-finalizer.argocd.argoproj.io
spec:
  project: default
  destination:
    server: https://kubernetes.default.svc
    namespace: dev
  source:
    repoURL: https://github.com/<your-username>/k8s-gitops.git
    targetRevision: main
    path: helm-charts/users
    helm:
      parameters:
        - name: image.repository
          value: myapp
        - name: image.tag
          value: 0.1.0
        - name: replicaCount
          value: "1"            # Helm parameters are strings: quote numbers
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
    syncOptions:
      - CreateNamespace=true
```

The prod file is the same with `name: users-prod`, `namespace: prod`, and `replicaCount: "2"`.

The `finalizers` line means deleting the Application also deletes the pods and services it created. Without it they are left orphaned.

---

## 7. App of Apps, AppProject and ApplicationSet

```mermaid
flowchart TD
  root[root app<br/>applied once by hand] --> proj[AppProject tutorial]
  root --> aset[ApplicationSet env-apps]
  aset --> appsdev[apps-dev] --> usersdev[users-dev]
  aset --> appsprod[apps-prod] --> usersprod[users-prod]
```

| Object | Job |
|---|---|
| Root app | The only thing applied by hand. Watches one folder and deploys the ArgoCD config found there |
| AppProject | Guardrails: which repos, namespaces and resource kinds are allowed |
| ApplicationSet | Template plus list. One Application per list item, replacing copy-pasted files |

### Layout

```
argocd-k8s-gitops/
├── argocd/
│   ├── root-app.yaml          # applied by hand, kept OUTSIDE the watched folder
│   └── project/               # folder the root app watches
│       ├── kustomization.yaml
│       ├── project.yaml
│       └── applicationset.yaml
├── envs/
└── helm-charts/
```

If a `kustomization.yaml` exists in a folder, ArgoCD builds it with Kustomize and deploys only the listed `resources`. Without one, it deploys every YAML file in the folder.

**`argocd/project/project.yaml`**

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: tutorial
  namespace: argocd
spec:
  description: Learning project
  sourceRepos:
    - https://github.com/<your-username>/k8s-gitops.git
  destinations:
    - server: https://kubernetes.default.svc
      namespace: argocd
    - server: https://kubernetes.default.svc
      namespace: dev
    - server: https://kubernetes.default.svc
      namespace: prod
  clusterResourceWhitelist:
    - group: ""
      kind: Namespace            # needed for CreateNamespace=true
  namespaceResourceWhitelist:
    - group: "*"
      kind: "*"
```

Avoid `"*"` for repos and destinations in production. Restrict each project to what the team needs.

**`argocd/project/applicationset.yaml`**

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: env-apps
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - list:
        elements:
          - env: dev
          - env: prod
  template:
    metadata:
      name: "apps-{{.env}}"
      finalizers:
        - resources-finalizer.argocd.argoproj.io
    spec:
      project: tutorial
      source:
        repoURL: https://github.com/<your-username>/k8s-gitops.git
        targetRevision: main
        path: "envs/{{.env}}"
        directory:
          recurse: true
      destination:
        server: https://kubernetes.default.svc
        namespace: argocd
      syncPolicy:
        automated:
          prune: true
          selfHeal: true
```

> **Caveat (verify on your ArgoCD version):** the tutorial zip's `applicationset.yaml` uses `{{.env}}` without `goTemplate: true`. As far as I understand, without that flag the older syntax `{{env}}` is expected, so `{{.env}}` may not be substituted. Setting `goTemplate: true` makes the dot syntax valid, and `missingkey=error` makes a typo fail loudly. If you ever see an app literally named `apps-{{.env}}`, the template is not being applied.

**`argocd/project/kustomization.yaml`**

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - project.yaml
  - applicationset.yaml
```

**`argocd/root-app.yaml`**

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: root
  namespace: argocd
  finalizers:
    - resources-finalizer.argocd.argoproj.io
spec:
  project: default
  destination:
    server: https://kubernetes.default.svc
    namespace: argocd
  source:
    repoURL: https://github.com/<your-username>/k8s-gitops.git
    targetRevision: main
    path: argocd/project
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
```

### Bootstrap

```powershell
kubectl get crd applicationsets.argoproj.io     # ApplicationSet must be installed
git add . ; git commit -m "add root app, project and applicationset" ; git push

# remove any hand-applied apps first (names would conflict)
kubectl delete application apps-dev apps-prod -n argocd

kubectl apply -f argocd\root-app.yaml            # the only manual step
kubectl get appproject,applicationset,applications -n argocd
```

Expected: `root`, `apps-dev`, `apps-prod`, `users-dev`, `users-prod`, all Synced and Healthy.

### Tests

* Delete `apps-dev`: the ApplicationSet recreates it within seconds.
* Change `replicaCount` in `envs/dev/...` and push: only dev changes.
* Remove an `envs/dev/users` folder and push: `prune: true` deletes the app.
* Adding a new environment needs both a new list element in the ApplicationSet **and** the namespace allowed in the AppProject (that is the guardrail working).

---

## 8. Cleaning up and teardown

### Order matters: delete from the bottom up

1. Leaf Applications (`users-*`)
2. The ApplicationSet
3. The mid-level apps (`apps-*`)
4. The AppProject **last**
5. The root app

If the project is deleted first, the Applications that belong to it show `Unknown` and hang in `Terminating`, because their finalizers wait for a cleanup that can no longer happen. In the UI you get:

```
Unable to load data: app is not allowed in project "tutorial", or the project does not exist
```

The UI cannot delete such an app. Use `kubectl`.

### Warning about deleting the root app

`kubectl delete application root -n argocd` cascades (finalizers) through the project, the ApplicationSet, every app and all pods. Deleting the `root-app.yaml` **file** does nothing to the cluster, because root watches `argocd/project`, not that file. Keep a copy of the file, since it is the bootstrap.

### Removing a stuck Application (finalizer escape hatch)

Check what is holding it:

```powershell
kubectl get applications -n argocd -o custom-columns=NAME:.metadata.name,DELETING:.metadata.deletionTimestamp
kubectl get application <name> -n argocd -o jsonpath="{.metadata.finalizers}"
```

Remove the finalizer:

```powershell
'{"metadata":{"finalizers":null}}' | Set-Content patch.json -Encoding ascii
kubectl patch application <name> -n argocd --type merge --patch-file patch.json
```

No patch file (note the escaped quotes for PowerShell):

```powershell
kubectl patch application <name> -n argocd --type merge -p '{\"metadata\":{\"finalizers\":null}}'
```

Or edit and delete the two `finalizers:` lines by hand:

```powershell
kubectl edit application <name> -n argocd
```

Removing a finalizer skips ArgoCD's own cleanup, so afterwards delete leftovers:

```powershell
kubectl delete application --all -n argocd
kubectl delete appproject tutorial -n argocd --ignore-not-found
kubectl delete namespace dev prod
kubectl get applications,applicationsets,appprojects -n argocd   # only the "default" project should remain
Remove-Item patch.json
```

### PowerShell pitfalls

* **Run one command per line.** Pasting two commands onto one line produced errors like `unable to read patch file: open patch.jsonkubectl` and `applications.argoproj.io "get" not found`. Wait for the prompt to return between commands.
* Inline JSON needs escaped quotes. A patch file avoids the problem.
* `NotFound` right after a patch usually means it worked: the object was already marked for deletion and vanished once the finalizer was removed.
* Keep the `port-forward` window open and use a second window for other commands.

---

## 9. Troubleshooting log (real errors we hit)

| Symptom / message | Cause | Fix |
|---|---|---|
| `app path does not exist` | `helm-charts/users` not at the repo root on `main` (wrong nesting, not pushed, wrong branch) | Check the path in the GitHub web UI. Fix structure, push |
| `nil pointer evaluating interface {}.port` (helm lint) | `service:` missing in `values.yaml` (unsaved, wrong place, wrong indentation, wrong filename) | `helm show values users`. A template path like `.Values.service.port` is a tree path; check every step exists |
| `[INFO] icon is recommended` | Cosmetic hint | Ignore |
| Readiness probe failed `connection refused` once or twice at startup | App not listening yet | Normal. Add `initialDelaySeconds` / `periodSeconds` |
| `Service ... cannot unmarshal object into ... ServiceSpec.spec.ports of type []v1.ServicePort` | `ports:` written as an object, missing the `-` list dash | Add the dash. Catch earlier with `helm template ... \| kubectl apply --dry-run=server -f -` |
| `Resource not found in cluster: v1/Service` | Sync failed or has not run for that resource | `kubectl describe application <name> -n argocd`, read `Operation State` message and `Conditions` |
| Liveness/readiness `connection refused` on `:8081` while the app listens on `:8080` | Pod was created from a revision with a wrong port (container port follows `service.port`, probes use `port: http`) | Compare the 3 layers (below). Check for a `service.port` override in the Application, confirm GitHub has the fix |
| Retry count 5 of 5, sync stopped | ArgoCD gave up on the failed revision | Push a fix, then Refresh / Hard Refresh / Sync |
| Deleting `root` leaves apps hanging | Project deleted before its apps | See section 8 |
| `ImagePullBackOff` | Image not available to minikube | Rebuild with `minikube image build` and check `minikube image ls` |

### The three-layer check (laptop, GitHub, cluster)

When what runs disagrees with what you wrote, compare in this order:

```powershell
# 1. Laptop
Get-Content .\helm-charts\users\values.yaml
helm template users-dev .\helm-charts\users

# 2. GitHub (what ArgoCD actually reads)
git status
git fetch
git log origin/main --oneline -5
git show origin/main:helm-charts/users/values.yaml

# 3. Cluster
kubectl get application users-dev -n argocd -o jsonpath="{.spec.source.helm.parameters}"
kubectl get deploy users-dev -n dev -o yaml | Select-String -Pattern "containerPort|port:|path:"
kubectl get application users-dev -n argocd -o jsonpath="{.status.sync.revision}"
git rev-parse origin/main        # should match the revision above
```

Rolling updates protect you: the old pod keeps serving until the new one passes its readiness probe, so a bad release does not take the service down.

### Design note: separate container port from service port

The chart ties both to `service.port`, which is why changing one breaks the probe. A cleaner version:

```yaml
service:
  port: 80
containerPort: 8080
```

with `containerPort: {{ .Values.containerPort }}` in the Deployment and `targetPort: http` in the Service.

---

## 10. Production on AWS: the Terraform folder

### How Terraform works

| | ArgoCD | Terraform |
|---|---|---|
| Desired state | YAML in Git | `.tf` files |
| What exists now | The cluster | AWS |
| Record of managed things | The Application | The **state file** |
| When it acts | Continuously | **Only when you run it** |

Workflow:

```powershell
terraform init       # download providers
terraform fmt
terraform validate   # syntax and references (works offline)
terraform plan       # preview: create / change / destroy
terraform apply      # execute
terraform destroy    # remove everything in the state
```

Building blocks: `provider` (plugin), `resource` (created and owned), `data` (read only), `locals` (constants). A resource is addressed `type.name`, and its attributes are read with `aws_vpc.main.id`.

The numbers in the file names are only for human reading order. Terraform loads every `.tf` file and orders work from **references**.

### How the files link together

```mermaid
flowchart TD
  A[0-1 locals + AWS provider] --> B[2-6 VPC, subnets, NAT, routes]
  B --> C[7 EKS cluster + IAM role]
  C --> D[8 Node group + IAM role]
  C --> H[10 Pod Identity add-on]
  D --> E[9 Helm provider config]
  E --> F[11 ArgoCD Helm release]
  F --> G[12 Image Updater + IAM role]
```

Two kinds of dependency:

* **Implicit**, through a reference: `vpc_id = aws_vpc.main.id` in `3-igw.tf`. At plan time the value is `(known after apply)`, and Terraform waits for the VPC.
* **Explicit**, through `depends_on`: NAT depends on the internet gateway; ArgoCD (`11`) depends on the node group (no nodes means Pending pods); Image Updater (`12`) depends on ArgoCD.

### File by file

| File | Creates | Notes |
|---|---|---|
| `0-locals.tf` | `env=prod`, `region=us-east-2`, 2 zones, `eks_name=demo`, `eks_version=1.30` | Referenced as `local.env`. Names like `prod-demo` are built from these |
| `1-providers.tf` | AWS provider, `aws ~> 5.60`, `required_version >= 1.0` | `~> 5.60` means 5.60 up to but not 6.0. No credentials in code; they come from env vars, a profile/SSO, or a CI role. `.terraform.lock.hcl` pins exact versions |
| `2-vpc.tf` | VPC `10.0.0.0/16` | DNS support and hostnames enabled (EKS needs them) |
| `3-igw.tf` | Internet gateway | Door between the VPC and the internet |
| `4-subnets.tf` | 2 private (`10.0.0.0/19`, `10.0.32.0/19`) and 2 public (`10.0.64.0/19`, `10.0.96.0/19`) subnets across `us-east-2a/b` | Subnet tags drive load balancer placement (below) |
| `5-nat.tf` | Elastic IP and **one** NAT gateway in `public_zone1` | Outbound internet for private subnets |
| `6-routes.tf` | Public route table (`0.0.0.0/0` via IGW), private route table (`0.0.0.0/0` via NAT), 4 associations | A subnet is public or private because of its route table, not its name |
| `7-eks.tf` | Cluster IAM role (trusts `eks.amazonaws.com`, `AmazonEKSClusterPolicy`) and cluster `prod-demo`, version 1.30 | Private subnets, public API endpoint, `authentication_mode = "API"`, creator gets admin |
| `8-nodes.tf` | Node IAM role (trusts `ec2.amazonaws.com`; Worker Node, CNI, ECR read-only policies) and node group `general` | `SPOT`, `t3.large`, desired 1, min 0, max 10, label `role=general`, `ignore_changes` on desired size |
| `9-helm-provider.tf` | Helm provider wired to the cluster via data sources | Gives Terraform access to install charts |
| `10-pod-Identity-addon.tf` | `eks-pod-identity-agent` add-on `v1.3.0-eksbuild.1` | Lets pods assume IAM roles |
| `11-argocd.tf` | Helm release `argocd`, chart `7.3.11`, namespace `argocd` | `values/argocd.yaml` sets `server.insecure: true` (TLS ends at a load balancer or ingress in front) |
| `12-image-updater.tf` | IAM role (trusts `pods.eks.amazonaws.com`, ECR read-only), pod identity association for service account `argocd-image-updater`, Helm release chart `0.11.0` | Values configure the ECR registry and an auth script. No `depends_on` on the Pod Identity add-on, but pods get no AWS credentials until the agent is running |

*(Files 7 to 12: summary from reading the files. Detailed lessons are still on the roadmap.)*

### Networking essentials (files 2 to 6)

```mermaid
flowchart TD
  NET[Internet] --> IGW[Internet gateway]
  IGW --> PUBA[Public subnet A<br/>10.0.64.0/19<br/>NAT gateway here]
  IGW --> PUBB[Public subnet B<br/>10.0.96.0/19]
  PRIVA[Private subnet A<br/>10.0.0.0/19<br/>EKS nodes] -->|outbound only| PUBA
  PRIVB[Private subnet B<br/>10.0.32.0/19<br/>EKS nodes] -->|outbound only| PUBA
```

1. **Public vs private is decided by the route table.** Public routes `0.0.0.0/0` to the internet gateway. Private routes it to the NAT gateway (outbound only).
2. **Nodes live in private subnets.** They still reach GitHub (ArgoCD) and ECR (Image Updater, image pulls) through NAT, but nothing on the internet can start a connection to them.
3. **Subnet tags are how Kubernetes finds subnets:**
   * `kubernetes.io/role/elb = 1` on public subnets (internet-facing load balancers)
   * `kubernetes.io/role/internal-elb = 1` on private subnets (internal load balancers)
   * `kubernetes.io/cluster/prod-demo = owned` must match the real cluster name, which is why it is built from `local.env` and `local.eks_name`.
4. **CIDR math:** a `/19` is 2^(32-19) = 8,192 addresses (AWS reserves 5). The four subnets use only the first half of the `/16`, leaving `10.0.128.0` onward free. On EKS every pod gets a real VPC IP, so large subnets are deliberate.
5. **Trade-off:** one NAT gateway is cheaper but is a single point of failure. If `us-east-2a` fails, nodes in `us-east-2b` lose outbound internet. High availability means one NAT gateway and one private route table per AZ.
6. EKS and NAT gateways are not covered by the AWS free tier.

Local comparison: minikube has none of this. Your cluster is one Docker container with its own address (for example `192.168.49.2`).

### Running Terraform in production

* **Remote state.** No `backend` block in this folder means a local `terraform.tfstate`. Production keeps state remote, encrypted and locked (commonly an S3 bucket with state locking). Treat state as sensitive; never commit it.
* **Plan in a pull request, apply from CI** using a short-lived IAM role, not long-lived access keys.
* **Separate state per environment.** `0-locals.tf` hardcodes `env = "prod"`. For dev and prod, use variables plus one state per environment so a dev change cannot touch prod.
* **Pin versions:** provider `~> 5.60`, Helm chart versions, and the lock file.
* Changing a core setting of a VPC replaces everything built inside it, because everything depends on it.

### Offline practice lab (no AWS account)

`terraform validate` on the real folder (do **not** run `apply`):

```powershell
cd path\to\200\terraform
terraform init
terraform validate
```

Mini lab that shows dependencies and replacement with local files:

```powershell
mkdir C:\tf-lab ; cd C:\tf-lab
```

`main.tf`:

```hcl
locals {
  env = "prod"
}

resource "local_file" "vpc" {
  filename = "${path.module}/out/${local.env}-vpc.txt"
  content  = "cidr=10.0.0.0/16"
}

resource "local_file" "subnet" {
  filename = "${path.module}/out/${local.env}-subnet.txt"
  content  = "vpc_id=${local_file.vpc.id}\ncidr=10.0.0.0/19"
}
```

```powershell
terraform init
terraform plan          # subnet content shows (known after apply), like aws_vpc.main.id
terraform apply
terraform state list
Get-Content .\out\prod-subnet.txt
# edit the vpc content, then:
terraform plan          # BOTH resources are replaced: dependents follow
terraform destroy
```

---

## 11. Production release flow (Image Updater and gitops.py)

Compare `envs/dev` and `envs/prod` in the original project:

* **Dev auto-updates.** Dev Applications carry Image Updater annotations:

  ```yaml
  argocd-image-updater.argoproj.io/image-list: users=<account>.dkr.ecr.us-east-2.amazonaws.com/users:0.x
  argocd-image-updater.argoproj.io/users.update-strategy: semver
  argocd-image-updater.argoproj.io/write-back-method: git
  ```

  A new image in ECR leads to Image Updater writing the new tag into Git, then ArgoCD deploys it.
* **Prod never auto-updates.** No annotations. A person promotes versions through a pull request.

`k8s-private-repo/gitops.py` (uses PyGithub and a `GITHUB_TOKEN`) automates the promotion workflow by creating a branch and a pull request:

| Action | What it does |
|---|---|
| `--action pause --target-env dev` | Adds `ignore-tags: '*'` to every Application in the env (freezes continuous delivery) |
| `--action resume --target-env dev` | Removes that annotation |
| `--action push --source-env dev --target-env prod` | Reads the tags currently deployed in dev and opens a "Production Push" PR updating `image.tag` in `envs/prod` |

Result: automatic speed in dev, human approval in prod.

Other production notes from the project:

* Image Updater authenticates to ECR with an auth script (`aws ecr get-authorization-token`) and credentials from Pod Identity, with the credentials cached for 10 hours.
* Nodes pull images through the node role's `AmazonEC2ContainerRegistryReadOnly` policy.
* The tutorial commits a (demo) SSH key in `git-repo-secret.yaml`. **Never commit real secrets to Git.** Use an external secrets mechanism instead (to be covered).

---

## 12. Command cheat sheet

```powershell
# ArgoCD / cluster
kubectl port-forward svc/argocd-server -n argocd 8080:443
kubectl get applications,applicationsets,appprojects -n argocd
kubectl describe application <name> -n argocd
kubectl get application <name> -n argocd -o jsonpath="{.spec.source.helm.parameters}"
kubectl get application <name> -n argocd -o jsonpath="{.status.sync.revision}"
kubectl get pods -n dev
kubectl logs -n dev deploy/users-dev
kubectl describe pod -n dev -l app=users-dev
kubectl get svc,deploy,pods -n dev
kubectl get ns
kubectl get crd applicationsets.argoproj.io

# Helm
helm lint users
helm template users-dev ./users --set image.tag=0.2.0
helm show values users
helm template users-dev .\helm-charts\users | kubectl apply --dry-run=server -f -

# minikube
minikube image build -t myapp:0.1.0 .
minikube image ls

# Git
git status ; git fetch ; git log origin/main --oneline -5
git show origin/main:<path>
git rm argocd/root-app.yaml

# Terraform
terraform init ; terraform fmt ; terraform validate ; terraform plan ; terraform apply ; terraform destroy
terraform state list
```

### Quick debugging checklist

1. `kubectl get applications -n argocd` (Sync and Health status)
2. `kubectl describe application <name> -n argocd` (read `Conditions` and `Operation State`)
3. `kubectl get pods -n <ns>` and `kubectl logs` / `kubectl describe pod`
4. Compare laptop, GitHub and cluster (section 9)
5. Hard Refresh in the UI, then Sync

---

## 13. Roadmap: what is left to learn

- [x] GitOps concepts and the reconcile loop
- [x] Local ArgoCD on minikube
- [x] Helm chart written by hand
- [x] dev/prod environment layout
- [x] App of Apps, AppProject, ApplicationSet
- [x] Cleanup and finalizers
- [x] Terraform foundations, files 0 and 1, dependency map, VPC (files 2 to 6)
- [ ] Terraform Part 2: EKS cluster and node group (files 7, 8) and IAM roles
- [ ] Terraform Part 3: Helm provider and Pod Identity (files 9, 10)
- [ ] Terraform Part 4: ArgoCD and Image Updater (files 11, 12)
- [ ] Image Updater and ECR in depth (semver strategy, git write-back)
- [ ] `gitops.py` pause / resume / push in practice
- [ ] Secrets and security best practices (no secrets in Git)
- [ ] Capstone: adapt everything to a real project