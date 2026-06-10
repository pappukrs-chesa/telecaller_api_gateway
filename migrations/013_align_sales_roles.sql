-- Phase 5 (B17): align telecaller auth roles with the LIVE sales system
-- (D:\sales-final, which logs in via the chesa gateway). That system models a
-- salesperson as a SAP SalesPersonCode and uses the role values
-- sale_staff (individual sales employee), coordinator (team lead), and
-- sale_head (sales manager) — there is no generic 'salesperson' role.
-- Add those three so sales users can exist and clear the requireRole gates;
-- the telecaller/manager/admin roles are kept.
ALTER TABLE login
  MODIFY COLUMN role
  ENUM('telecaller','manager','admin','sale_staff','coordinator','sale_head')
  NOT NULL DEFAULT 'telecaller';
