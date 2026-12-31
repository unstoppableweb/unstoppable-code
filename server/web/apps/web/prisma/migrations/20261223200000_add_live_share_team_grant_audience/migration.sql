-- Live share audiences (CAN-10986). A grant reached through a live share's
-- team audience. Added in its own migration so the next one can use it.
--
-- Rollback: enum values cannot be dropped in place. Nothing writes TEAM
-- while the code that sets team audiences is reverted, so it stays inert.
ALTER TYPE "SharedContainerGrantAudience" ADD VALUE 'TEAM';
