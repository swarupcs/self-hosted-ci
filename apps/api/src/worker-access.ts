import type { PoolClient } from "pg";

export async function revokeWorkerAccess(client: PoolClient, id: string) {
  await client.query("DELETE FROM server_credentials WHERE server_id=$1", [id]);
  await client.query(
    "UPDATE server_enrollment_tokens SET used_at=coalesce(used_at,now()) WHERE server_id=$1",
    [id],
  );
  await client.query(
    "UPDATE agent_commands SET state='expired',payload='' WHERE server_id=$1 AND state IN ('pending','delivered')",
    [id],
  );
}
