# One persistent native Jobs scheduler in the existing AWFL GKE cluster.
# Workloads are initiated by the authenticated Workflows API; this pod does
# not expose a public endpoint or accept user-supplied workflow binaries.
# All infrastructure and GKE/SA IAM live in this existing remote TF state.

variable "native_jobs_image" {
  description = "Immutable server image deployed to Jobs Cloud Run and this GKE scheduler"
  type        = string
  validation {
    condition     = can(regex("^us-central1-docker[.]pkg[.]dev/awfl-us/app/api:[0-9a-f]{40}$", var.native_jobs_image))
    error_message = "native_jobs_image must be the immutable SHA-tagged AWFL server image."
  }
}

# Keep native execution on its original Firestore journal while existing
# legacy roots drain. Document-provider cutover is an explicit second flag.
# Terraform owns both values; do not patch the GKE Deployment by hand.
variable "native_jobs_document_backend" {
  type        = string
  description = "Shared Jobs document provider: firestore or postgres"
  default     = "postgres"
  validation {
    condition     = contains(["firestore", "postgres"], var.native_jobs_document_backend)
    error_message = "native_jobs_document_backend must be firestore or postgres"
  }
}

variable "native_jobs_document_store_enabled" {
  type        = bool
  description = "Use PostgreSQL provider-neutral native memory execution; durable Firestore mode deferred"
  default     = true
}

data "google_client_config" "native_scheduler" {}

data "google_container_cluster" "native_scheduler" {
  project  = var.project_id
  name     = "awfl-gke"
  location = var.region
}

provider "kubernetes" {
  host                   = "https://${data.google_container_cluster.native_scheduler.endpoint}"
  token                  = data.google_client_config.native_scheduler.access_token
  cluster_ca_certificate = base64decode(data.google_container_cluster.native_scheduler.master_auth[0].cluster_ca_certificate)
}

# Use the same authorized identity as the existing Cloud Run Jobs service.
# The Jobs sidecar itself is private to GKE; IAM on Cloud Run Jobs remains in
# main.tf. Workload Identity avoids user credentials or JSON SA keys.
resource "google_service_account_iam_member" "native_scheduler_workload_identity" {
  service_account_id = "projects/${var.project_id}/serviceAccounts/${local.runtime_sa}"
  role               = "roles/iam.workloadIdentityUser"
  member             = "serviceAccount:${var.project_id}.svc.id.goog[awfl/native-jobs]"
}

resource "kubernetes_service_account_v1" "native_scheduler" {
  metadata {
    name      = "native-jobs"
    namespace = "awfl"
    annotations = {
      "iam.gke.io/gcp-service-account" = local.runtime_sa
    }
    labels = {
      app = "awfl-native-jobs"
    }
  }
  depends_on = [google_service_account_iam_member.native_scheduler_workload_identity]
}

# Retain the old Deployment definition as a rollback target, but no idle
# native execution compute in the on-demand transport.
variable "native_jobs_persistent_replicas" {
  description = "Legacy detached recovery replicas; set to 1 only during rollback"
  type        = number
  default     = 0
  validation {
    condition     = contains([0, 1], var.native_jobs_persistent_replicas)
    error_message = "Legacy scheduler replicas must be 0 or 1."
  }
}

resource "kubernetes_deployment_v1" "native_scheduler" {
  # Only bootstrap image is supplied by manual Terraform apply.
  # Subsequent image revisions are deployed by server CI using kubectl.
  lifecycle {
    ignore_changes = [spec[0].template[0].spec[0].container[0].image]
  }

  metadata {
    name      = "native-jobs"
    namespace = "awfl"
    labels = {
      app = "awfl-native-jobs"
    }
  }
  wait_for_rollout = true

  spec {
    replicas = var.native_jobs_persistent_replicas
    # Keep a ready Jobs worker while the replacement image is pulled.
    # Detached execution ownership is fenced by the durable store, so the
    # old and new workers may overlap safely during a rolling deployment.
    strategy {
      type = "RollingUpdate"
      rolling_update {
        max_surge       = "1"
        max_unavailable = "0"
      }
    }
    selector {
      match_labels = {
        app = "awfl-native-jobs"
      }
    }
    template {
      metadata {
        labels = {
          app = "awfl-native-jobs"
        }
      }
      spec {
        service_account_name             = kubernetes_service_account_v1.native_scheduler.metadata[0].name
        termination_grace_period_seconds = 45
        # Match the existing live pod security/scheduling configuration.
        security_context {
          run_as_non_root = false
          seccomp_profile {
            type = "RuntimeDefault"
          }
        }
        toleration {
          key      = "kubernetes.io/arch"
          operator = "Equal"
          value    = "amd64"
          effect   = "NoSchedule"
        }

        container {
          name              = "jobs"
          image             = var.native_jobs_image
          image_pull_policy = "Always"
          security_context {
            allow_privilege_escalation = false
            privileged                 = false
            read_only_root_filesystem  = false
            run_as_non_root            = false
            capabilities {
              drop = ["NET_RAW"]
            }
          }

          port {
            name           = "http"
            container_port = 8080
          }
          env {
            name  = "SERVICE_TARGET"
            value = "start:jobs"
          }
          env {
            name  = "PORT"
            value = "8080"
          }
          env {
            name  = "NODE_ENV"
            value = "production"
          }
          env {
            name  = "GCP_PROJECT"
            value = var.project_id
          }
          env {
            name  = "GOOGLE_CLOUD_PROJECT"
            value = var.project_id
          }
          env {
            name  = "AWFL_NATIVE_EXECUTION_ENABLED"
            value = "1"
          }
          # Match Cloud Run API/Jobs; dispatch still follows each persisted mode.
          env {
            name  = "AWFL_NATIVE_MEMORY_EXECUTION_ENABLED"
            value = "1"
          }
          env {
            name  = "AWFL_NATIVE_DETACHED_GKE_ENABLED"
            value = "1"
          }
          env {
            name  = "AWFL_NATIVE_PERSISTENT_WORKER"
            value = "1"
          }

          # Keep this in sync with Cloud Run API/Jobs during the finite cutover.
          # PostgreSQL is now the selected production document backend; native execution journal stays legacy until drained.
          env {
            name  = "AWFL_DOCUMENT_STORAGE_BACKEND"
            value = var.native_jobs_document_backend
          }
          env {
            name  = "AWFL_NATIVE_DOCUMENT_STORE_ENABLED"
            value = var.native_jobs_document_store_enabled ? "1" : "0"
          }
          env {
            name  = "AWFL_CLOUD_SQL_INSTANCE"
            value = "awfl-us:us-central1:awfl-native-storage-bench"
          }
          env {
            name  = "AWFL_POSTGRES_DB"
            value = "awfl_prod"
          }
          env {
            name  = "AWFL_POSTGRES_IAM_USER"
            value = trimsuffix(local.runtime_sa, ".gserviceaccount.com")
          }
          env {
            name  = "AWFL_POSTGRES_POOL_SIZE"
            value = "2"
          }
          # Same in-process Firestore tracing as Cloud Run Jobs.
          env {
            name  = "AWFL_FIRESTORE_TRACE_ENABLED"
            value = "1"
          }
          env {
            name  = "AWFL_FIRESTORE_TRACE_SAMPLE_RATE"
            value = "1"
          }
          env {
            name  = "AWFL_NATIVE_ARTIFACT_BUCKET"
            value = "${var.project_id}-native-workflows"
          }
          env {
            name  = "AWFL_NATIVE_JOBS_URL"
            value = "https://jobs-4wmfqir74q-uc.a.run.app"
          }
          env {
            name  = "WORKFLOWS_BASE_URL"
            value = "https://jobs-4wmfqir74q-uc.a.run.app"
          }
          env {
            name  = "WORKFLOWS_LOCATION"
            value = var.region
          }
          env {
            name  = "ALLOW_SKIP_AUTH"
            value = "0"
          }

          resources {
            requests = {
              cpu               = "1000m"
              memory            = "2Gi"
              ephemeral-storage = "1Gi"
            }
            limits = {
              cpu               = "2000m"
              memory            = "4Gi"
              ephemeral-storage = "1Gi"
            }
          }

          readiness_probe {
            http_get {
              path = "/health"
              port = 8080
            }
            initial_delay_seconds = 10
            period_seconds        = 10
          }
          liveness_probe {
            http_get {
              path = "/health"
              port = 8080
            }
            initial_delay_seconds = 30
            period_seconds        = 20
          }
        }
      }
    }
  }
  depends_on = [google_service_account_iam_member.native_scheduler_workload_identity]
}

output "native_scheduler_deployment" {
  value = kubernetes_deployment_v1.native_scheduler.metadata[0].name
}

# GitHub deployer can discover the GKE API endpoint; Kubernetes RBAC below
# limits its actual write access to this deployment in the AWFL namespace.
resource "google_project_iam_member" "native_scheduler_deployer_cluster_viewer" {
  project = var.project_id
  role    = "roles/container.clusterViewer"
  member  = "serviceAccount:github-deployer@${var.project_id}.iam.gserviceaccount.com"
}

resource "kubernetes_role_v1" "native_scheduler_image_deployer" {
  metadata {
    name      = "native-jobs-image-deployer"
    namespace = "awfl"
  }
  rule {
    api_groups     = ["apps"]
    resources      = ["deployments"]
    resource_names = ["native-jobs"]
    verbs          = ["get", "patch", "watch"]
  }
}

resource "kubernetes_role_binding_v1" "native_scheduler_image_deployer" {
  metadata {
    name      = "native-jobs-image-deployer"
    namespace = "awfl"
  }
  role_ref {
    api_group = "rbac.authorization.k8s.io"
    kind      = "Role"
    name      = kubernetes_role_v1.native_scheduler_image_deployer.metadata[0].name
  }
  subject {
    kind      = "User"
    name      = "github-deployer@${var.project_id}.iam.gserviceaccount.com"
    api_group = "rbac.authorization.k8s.io"
  }
}

# Native finite workers can launch their own detached children. Cloud Run's
# runtime identity must also be able to create/read Jobs for root launches.
resource "kubernetes_role_v1" "native_execution_job_launcher" {
  metadata {
    name      = "native-execution-job-launcher"
    namespace = "awfl"
  }
  rule {
    api_groups = ["batch"]
    resources  = ["jobs"]
    verbs      = ["get", "create"]
  }
}

resource "kubernetes_role_binding_v1" "native_execution_job_launcher" {
  metadata {
    name      = "native-execution-job-launcher"
    namespace = "awfl"
  }
  role_ref {
    api_group = "rbac.authorization.k8s.io"
    kind      = "Role"
    name      = kubernetes_role_v1.native_execution_job_launcher.metadata[0].name
  }
  subject {
    kind      = "ServiceAccount"
    name      = kubernetes_service_account_v1.native_scheduler.metadata[0].name
    namespace = "awfl"
  }
  subject {
    kind      = "User"
    name      = local.runtime_sa
    api_group = "rbac.authorization.k8s.io"
  }
}
