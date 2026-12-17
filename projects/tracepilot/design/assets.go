package design

import _ "embed"

// CoreSQL 与设计文档共用同一份迁移，禁止另建一套小表模拟租约。
//
//go:embed sql/001_core.sql
var CoreSQL string

//go:embed contracts/tools.json
var Tools []byte
