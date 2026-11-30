-- CreateEnum
CREATE TYPE "FormKind" AS ENUM ('SURVEY', 'CONSENT', 'FORM');

-- CreateEnum
CREATE TYPE "FormStatus" AS ENUM ('OPEN', 'CLOSED');

-- CreateTable
CREATE TABLE "forms" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "kind" "FormKind" NOT NULL DEFAULT 'SURVEY',
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "questions" JSONB NOT NULL,
    "audience" JSONB NOT NULL,
    "anonymous" BOOLEAN NOT NULL DEFAULT false,
    "perChild" BOOLEAN NOT NULL DEFAULT false,
    "status" "FormStatus" NOT NULL DEFAULT 'OPEN',
    "closesAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "recipientCount" INTEGER NOT NULL DEFAULT 0,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "forms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "form_recipients" (
    "id" TEXT NOT NULL,
    "formId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "audienceGroup" TEXT NOT NULL,
    "studentId" TEXT,
    "childKey" TEXT NOT NULL DEFAULT '',
    "respondedAt" TIMESTAMP(3),
    "remindedAt" TIMESTAMP(3),

    CONSTRAINT "form_recipients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "form_responses" (
    "id" TEXT NOT NULL,
    "formId" TEXT NOT NULL,
    "recipientId" TEXT,
    "decision" TEXT,
    "answers" JSONB NOT NULL,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "form_responses_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "forms_tenantId_createdAt_idx" ON "forms"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "form_recipients_userId_respondedAt_idx" ON "form_recipients"("userId", "respondedAt");

-- CreateIndex
CREATE UNIQUE INDEX "form_recipients_formId_userId_childKey_key" ON "form_recipients"("formId", "userId", "childKey");

-- CreateIndex
CREATE UNIQUE INDEX "form_responses_recipientId_key" ON "form_responses"("recipientId");

-- CreateIndex
CREATE INDEX "form_responses_formId_idx" ON "form_responses"("formId");

-- AddForeignKey
ALTER TABLE "forms" ADD CONSTRAINT "forms_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "form_recipients" ADD CONSTRAINT "form_recipients_formId_fkey" FOREIGN KEY ("formId") REFERENCES "forms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "form_recipients" ADD CONSTRAINT "form_recipients_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "form_recipients" ADD CONSTRAINT "form_recipients_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "form_responses" ADD CONSTRAINT "form_responses_formId_fkey" FOREIGN KEY ("formId") REFERENCES "forms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "form_responses" ADD CONSTRAINT "form_responses_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "form_recipients"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Existing schools' Organization Owner roles gain the forms permission.
UPDATE "roles"
SET "permissions" = array_append("permissions", 'communication.forms')
WHERE "name" = 'Organization Owner' AND "tenantId" IS NOT NULL AND NOT ('communication.forms' = ANY("permissions"));
