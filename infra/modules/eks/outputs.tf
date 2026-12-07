output "cluster_name" { value = aws_eks_cluster.main.name }
output "cluster_endpoint" { value = aws_eks_cluster.main.endpoint }
output "oidc_provider_arn" { value = aws_iam_openid_connect_provider.eks.arn }
output "tickets_irsa_role_arn" { value = aws_iam_role.tickets_irsa.arn }
output "notifications_irsa_role_arn" { value = aws_iam_role.notifications_irsa.arn }
