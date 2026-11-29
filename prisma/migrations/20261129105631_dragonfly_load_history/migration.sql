-- CreateTable
CREATE TABLE "DragonflyLoadHistory" (
    "id" TEXT NOT NULL,
    "instance" TEXT NOT NULL,
    "memoryUsedBytes" BIGINT NOT NULL,
    "cpuSysSeconds" DOUBLE PRECISION NOT NULL,
    "cpuUserSeconds" DOUBLE PRECISION NOT NULL,
    "sampledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DragonflyLoadHistory_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DragonflyLoadHistory_instance_sampledAt_idx" ON "DragonflyLoadHistory"("instance", "sampledAt");
