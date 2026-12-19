package agent

import (
	"strings"
	"testing"

	"v1/internal/credentials"
	"v1/internal/store"
)

func TestCredentialsToolOnlyExposedWhenEnabled(t *testing.T) {
	base := ChatParams{Project: &store.Project{}, SkipCompactionSnapshot: true}
	if hasToolName(base.ToolSet(), "credentials") {
		t.Fatal("credentials tool must be hidden without enabled credentials")
	}
	withCreds := base
	withCreds.Credentials = []credentials.Credential{{Name: "API", Env: "API_KEY", Value: "secret-value"}}
	if !hasToolName(withCreds.ToolSet(), "credentials") {
		t.Fatal("credentials tool must be exposed when a credential is enabled")
	}
}

func TestCredentialsToolNeverReturnsSecretValues(t *testing.T) {
	const secret = "super-secret-value"
	e := &Executor{Credentials: []credentials.Credential{
		{Name: "Service API", Env: "SERVICE_API_KEY", Value: secret},
	}}
	out, err := e.credentialsTool()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "SERVICE_API_KEY") || !strings.Contains(out, "Service API") {
		t.Fatalf("result missing credential metadata: %s", out)
	}
	if strings.Contains(out, secret) {
		t.Fatalf("credential value leaked into tool result: %s", out)
	}
}

func TestCredentialEnvAndPrepareExecutor(t *testing.T) {
	creds := []credentials.Credential{{Name: "API", Env: "API_KEY", Value: "secret-value"}}
	p := ChatParams{Project: &store.Project{}, SkipCompactionSnapshot: true, Credentials: creds}
	exec := &Executor{}
	p.Exec = exec
	p.PrepareExecutor()
	if len(exec.Credentials) != 1 || exec.Credentials[0].Env != "API_KEY" {
		t.Fatalf("PrepareExecutor did not copy credentials: %+v", exec.Credentials)
	}
	env := exec.credentialEnv()
	if !envHas(env, "API_KEY") {
		t.Fatalf("credential env missing API_KEY: %v", env)
	}
	cmdEnv := commandEnv("echo hi", "", env...)
	if !envHas(cmdEnv, "API_KEY") {
		t.Fatal("commandEnv dropped credential variables")
	}
}
