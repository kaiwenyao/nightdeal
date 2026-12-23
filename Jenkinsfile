// =============================================================================
// NightDeal 持续集成流水线（测试 + 构建 + 镜像推送 + GitOps）
// =============================================================================
// 运行形态与 vimpaste 项目一致：在常驻 Ubuntu 构建节点（标签 docker-builder）上
// 直接运行。节点以普通用户 jenkins 运行（在 docker 组），自身不装 Go 和 Node.js，
// 检查、测试与前端构建都通过 docker run 在官方镜像中执行，镜像构建与推送直接用
// 宿主机的 docker CLI。PostgreSQL 测试库是每次构建独立启动的临时容器（tmpfs
// 存储、不映射宿主机端口，通过共享网络命名空间访问），post 阶段清理。
//
// 本仓库前后端一体，只产出一个镜像 ghcr.io/kaiwenyao/nightdeal，标签只打 commit
// 短 SHA，不打 latest，每个 commit 的镜像不可变，可随时按 SHA 回溯。
// GitOps 目标清单是 k3s-home 仓库的 apps/nightdeal/deployment.yaml。
// =============================================================================
pipeline {
    agent { label 'docker-builder' }

    options {
        // 常驻节点上卡死的构建会一直占用 executor，超时时间留足依赖下载与镜像构建余量
        timeout(time: 30, unit: 'MINUTES')
    }

    environment {
        // BUILD_TAG 含 Jenkins 任务名（可能带 / 等 Docker 容器名不允许的字符）与末尾构建编号，只替换非法字符、不截断，保证每个构建名字唯一
        PG_CONTAINER = ('nightdeal-pg-' + env.BUILD_TAG).replaceAll('[^a-zA-Z0-9_.-]', '-')
    }

    stages {
        stage('1. 拉取代码') {
            steps {
                checkout scm
            }
        }

        // 只有会影响镜像或流水线本身的改动才构建；只改 README、截图、LICENSE、e2e、
        // docker-compose.yml、start-local.sh 等文件时，2~5 全部跳过。
        // 新增会进镜像的目录或文件时，记得同步加到这里和 .dockerignore。
        stage('测试、构建与发布') {
            when {
                anyOf {
                    changeset pattern: 'cmd/**'
                    changeset pattern: 'internal/**'
                    changeset pattern: 'web/**'
                    changeset pattern: 'go.mod'
                    changeset pattern: 'go.sum'
                    changeset pattern: 'Dockerfile'
                    changeset pattern: '.dockerignore'
                    changeset pattern: 'Jenkinsfile'
                    // 手动点 Build Now 始终构建
                    triggeredBy 'UserIdCause'
                    // 分支的首次构建没有可对比的上一次构建，changeset 为空，此时也要构建
                    expression { currentBuild.previousBuild == null }
                }
            }
            stages {
                stage('2. 代码检查与测试') {
                    steps {
                        // 先启动本构建专用的 PostgreSQL（不映射宿主机端口，避免并发构建冲突），
                        // 与后续代码检查并行初始化；go 容器用 --network container:... 共享其网络
                        echo '启动测试数据库...'
                        sh '''
                            docker run -d --init \
                                --name "$PG_CONTAINER" \
                                --cpus 1 --memory 512m \
                                --tmpfs /var/lib/postgresql/data:rw,size=256m \
                                -e POSTGRES_USER=avalon \
                                -e POSTGRES_PASSWORD=avalon \
                                -e POSTGRES_DB=avalon \
                                postgres:17-alpine
                        '''

                        echo '正在检查 gofmt 与 go vet...'
                        sh '''
                            docker run --rm --init --user "$(id -u):$(id -g)" --cpus 2 --memory 4g \
                                -v "$WORKSPACE:$WORKSPACE" -w "$WORKSPACE" -e HOME=/tmp \
                                golang:1.25.8-alpine sh -ec '
                                    files=$(gofmt -l cmd internal)
                                    if [ -n "$files" ]; then echo "以下文件需要 gofmt："; echo "$files"; exit 1; fi
                                    go vet ./...
                                '
                        '''

                        // postgres 首次初始化会先起一个只监听 unix socket 的临时服务，
                        // 必须用 pg_isready -h 127.0.0.1 探测 TCP 端口，避免误判已就绪
                        echo '正在等待测试数据库就绪...'
                        sh '''
                            timeout=60
                            until docker exec "$PG_CONTAINER" pg_isready -h 127.0.0.1 -U avalon -d avalon >/dev/null 2>&1; do
                                timeout=$((timeout - 2))
                                if [ "$timeout" -le 0 ]; then
                                    echo 'PostgreSQL 测试容器 60 秒内未就绪，容器日志如下：'
                                    docker logs "$PG_CONTAINER" || true
                                    exit 1
                                fi
                                sleep 2
                            done
                        '''

                        // 规则引擎单测 + 数据库/WebSocket 集成测试；连不上数据库会直接失败
                        echo '正在运行 Go 测试...'
                        sh '''
                            docker run --rm --init --user "$(id -u):$(id -g)" --cpus 2 --memory 4g \
                                -v "$WORKSPACE:$WORKSPACE" -w "$WORKSPACE" -e HOME=/tmp \
                                --network "container:$PG_CONTAINER" \
                                -e TEST_DATABASE_URL="postgres://avalon:avalon@127.0.0.1:5432/postgres?sslmode=disable" \
                                golang:1.25.8-alpine go test -count=1 ./...
                        '''
                    }
                }

                stage('3. 构建前端') {
                    steps {
                        // npm run build 含 TypeScript 类型检查：让编译错误在独立阶段就暴露，
                        // 比等到 docker build 内部才失败更清晰
                        echo '安装依赖并构建前端...'
                        sh '''
                            docker run --rm --init --user "$(id -u):$(id -g)" --cpus 2 --memory 4g \
                                -v "$WORKSPACE:$WORKSPACE" -w "$WORKSPACE/web" -e HOME=/tmp -e NO_COLOR=1 \
                                node:24-alpine sh -ec 'npm ci && npm run build'
                        '''
                    }
                }

                stage('4. 构建并推送镜像') {
                    // 不区分分支与 PR：任何构建（包括 PR 构建）都推送镜像，
                    // 便于在合入前就能拿 PR 的镜像到真实环境（如 k3s）验证。
                    // 标签是本次 commit 的短 SHA，各分支/PR 的镜像互不覆盖。
                    steps {
                        script {
                            // GitHub Container Registry 登录凭据：与 vimpaste 共用专用凭据
                            // ghcr-token（usernamePassword 类型）：用户名 = kaiwenyao，密码 =
                            // 勾选了 write:packages 的 classic PAT。该凭据只用于推镜像，
                            // 权限最小化；Git 操作走 k3s-home-write。
                            withCredentials([usernamePassword(credentialsId: 'ghcr-token', usernameVariable: 'GHCR_USER', passwordVariable: 'GHCR_PASS')]) {
                                def gitCommit = sh(returnStdout: true, script: 'git rev-parse --short HEAD').trim()

                                // 镜像名 ghcr.io/<GitHub 用户名>/nightdeal，标签 = commit 短 SHA。
                                // ghcr 要求命名空间全小写，这里统一 toLowerCase 兜底。
                                def image = "ghcr.io/${env.GHCR_USER.toLowerCase()}/nightdeal:${gitCommit}"

                                // 节点常驻：DOCKER_CONFIG 放在工作区外的临时目录，不写 $HOME/.docker，
                                // 也不进入构建上下文，结束后无论成败都删除。
                                withEnv([
                                    "DOCKER_CONFIG=${env.WORKSPACE_TMP}/docker-config",
                                    "IMAGE=${image}"
                                ]) {
                                    try {
                                        // --password-stdin 避免令牌出现在进程命令行中
                                        sh 'mkdir -p "$DOCKER_CONFIG" && echo "$GHCR_PASS" | docker login ghcr.io -u "$GHCR_USER" --password-stdin'

                                        // build + push 放在同一个 sh 进程里持锁执行：同一 commit 的分支/PR
                                        // 构建并发推送同一标签时会互相顶掉 manifest，用 flock 互斥即可
                                        sh '''
                                            set -eu

                                            mkdir -p "$HOME/.cache/nightdeal-ci"
                                            exec 9>"$HOME/.cache/nightdeal-ci/publish.lock"
                                            flock 9

                                            echo "准备推送镜像: $IMAGE"
                                            # 只打 commit 短 SHA 标签并推送；不打 latest
                                            docker build -t "$IMAGE" .
                                            docker push "$IMAGE"
                                        '''
                                    } finally {
                                        sh 'rm -rf "$DOCKER_CONFIG"'
                                    }
                                }
                            }
                        }
                    }
                }

                // GitOps 落地：把 k3s-home 中 nightdeal 的镜像更新为本次构建的镜像，
                // 并直接 commit + push 到 k3s-home main；清单已是当前镜像时跳过。
                //
                // 只匹配新镜像名 nightdeal，不会改动旧 NestJS 后端的 nightdeal-backend：
                // 两者数据库表名相同但结构不同，切换前必须先换用独立数据库，因此首次
                // 切换由人工修改 k3s-home 清单完成，之后本 stage 自动接管。
                stage('5. 更新 GitOps 清单') {
                    when {
                        branch 'main'
                    }

                    steps {
                        withCredentials([
                            usernamePassword(
                                credentialsId: 'k3s-home-write',
                                usernameVariable: 'GITOPS_USER',
                                passwordVariable: 'GITOPS_TOKEN'
                            )
                        ]) {
                            sh '''
                                set -eu

                                rm -rf gitops-repo

                                # 常驻节点上并发构建不能共用固定 askpass 路径，放到本构建临时目录并随退出删除
                                mkdir -p "$WORKSPACE_TMP"
                                ASKPASS=$(mktemp "$WORKSPACE_TMP/git-askpass.XXXXXX")
                                trap 'rm -f "$ASKPASS"' EXIT

                                cat > "$ASKPASS" <<'EOF'
#!/bin/sh
case "$1" in
  *Username*) echo "$GITOPS_USER" ;;
  *Password*) echo "$GITOPS_TOKEN" ;;
esac
EOF

                                chmod 700 "$ASKPASS"

                                GIT_ASKPASS="$ASKPASS" \
                                GIT_TERMINAL_PROMPT=0 \
                                git clone https://github.com/kaiwenyao/k3s-home.git gitops-repo

                                MANIFEST=apps/nightdeal/deployment.yaml
                                NEW_IMAGE="ghcr.io/kaiwenyao/nightdeal:$(git rev-parse --short HEAD)"

                                if ! grep -q "image: ghcr.io/kaiwenyao/nightdeal:" "gitops-repo/$MANIFEST"; then
                                    echo "k3s-home 的 $MANIFEST 尚未切换到 ghcr.io/kaiwenyao/nightdeal，跳过部署"
                                    exit 0
                                fi

                                echo "部署镜像: $NEW_IMAGE"

                                sed -i \
                                  "s#image: ghcr.io/kaiwenyao/nightdeal:.*#image: ${NEW_IMAGE}#" \
                                  "gitops-repo/$MANIFEST"

                                if git -C gitops-repo diff --quiet -- "$MANIFEST"; then
                                    echo "GitOps 清单已经是当前镜像，无需更新"
                                    exit 0
                                fi

                                git -C gitops-repo config user.name "Jenkins"
                                git -C gitops-repo config user.email "jenkins@nightdeal.local"

                                git -C gitops-repo add "$MANIFEST"
                                git -C gitops-repo commit -m "deploy(nightdeal): ${NEW_IMAGE##*:}"

                                GIT_ASKPASS="$ASKPASS" \
                                GIT_TERMINAL_PROMPT=0 \
                                git -C gitops-repo push origin main
                            '''
                        }
                    }
                }
            }
        }
    }

    post {
        success {
            echo "✅ 流水线完成（没有代码改动时会跳过测试、构建与发布）"
        }
        failure {
            echo "❌ 测试、构建或推送失败，请检查日志"
        }
        always {
            script {
                // 各步清理互不影响：即使没拿到 agent 或某步失败，也不掩盖真实构建结果
                try {
                    sh 'docker rm -f -v "$PG_CONTAINER" || true'
                } catch (err) {
                    echo "清理 PostgreSQL 测试容器时出错（已忽略）：${err}"
                }
                try {
                    cleanWs()
                } catch (err) {
                    echo "清理工作空间时出错（已忽略）：${err}"
                }
            }
        }
    }
}
