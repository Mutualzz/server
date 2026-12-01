import { S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";

const s3Config: S3ClientConfig = {
    region: "auto",
    credentials: {
        accountId: process.env.AWS_ACCOUNT_ID,
        accessKeyId: process.env.AWS_ACCESS_KEY!,
        secretAccessKey: process.env.AWS_ACCESS_SECRET!,
    },
    endpoint: process.env.AWS_ENDPOINT,
};

const s3Client = new S3Client(s3Config);

const s3StreamClient = new S3Client({
    ...s3Config,
    responseChecksumValidation: "WHEN_REQUIRED",
    requestHandler: { httpsAgent: { maxSockets: Infinity } },
});

const bucketName = process.env.AWS_BUCKET!;

export { bucketName, s3Client, s3StreamClient };
